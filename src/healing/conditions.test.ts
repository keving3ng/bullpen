import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../store/db.js';
import { appendEvent, listEvents } from '../store/events.js';
import type { NewEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { ResourceGuard } from '../coordinator/resource-guard.js';
import type { GuardRoot, ProcEntry, ProcSource, RunProgress } from '../coordinator/resource-guard.js';
import type { RunActivity } from '../coordinator/supervisor.js';
import {
  diskCondition, failureSignature, healedRecently, leftoversCondition, loopStalledCondition, memoryCondition, repeatFailureCondition, stalledRunCondition,
  unreachableCondition,
} from './conditions.js';
import type { HealingGuard, HealingSupervisor, MemoryUsage } from './conditions.js';
import { Healer } from './healer.js';
import type { Condition } from './healer.js';
import { blockRepeatedTicket, HEALING_THRESHOLDS } from './build.js';
import { cgroupMemoryUsage, diskUsage } from './probes.js';

const MINUTE = 60_000;
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const COORD_UID = 1001;

interface World {
  now: number;
  events: NewEvent[];
  notices: string[];
}

function world(): World {
  return { now: 1_800_000_000_000, events: [], notices: [] };
}

function healerFor(w: World, condition: Condition): Healer {
  return new Healer({
    conditions: [condition],
    record: (event) => w.events.push(event),
    notify: async (text) => {
      w.notices.push(text);
    },
    now: () => w.now,
  });
}

async function minutes(w: World, healer: Healer, count: number, each?: () => void): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    each?.();
    await healer.check();
    w.now += MINUTE;
  }
  await healer.settled();
}

const actions = (w: World): string[] => w.events.filter((event) => event.kind === 'healing').map((event) => `${String(event.payload['action'])}${event.payload['fix'] === undefined ? '' : `:${String(event.payload['fix'])}`}`);

function activity(runId: string, overrides: Partial<RunActivity> = {}): RunActivity {
  return { runId, project: 'vivi', ticket: 'VIVI-82', startedAt: '2026-12-06T10:00:00Z', lastOutputAtMs: 0, restarted: false, ending: false, ...overrides };
}

class FakeSupervisor implements HealingSupervisor {
  runs: RunActivity[] = [];
  restarts: Array<{ runId: string; reason: string }> = [];
  ends: Array<{ runId: string; reason: string; requeue: boolean }> = [];
  leftovers: Array<{ project: string; ticket: string; workDir: string }> = [];
  removable = true;
  constructor(private readonly w: World) {}
  runActivity(): RunActivity[] {
    return this.runs;
  }
  restartAttempt(runId: string, reason: string): boolean {
    const run = this.runs.find((candidate) => candidate.runId === runId);
    if (run === undefined || run.restarted) return false;
    this.restarts.push({ runId, reason });
    run.restarted = true;
    run.lastOutputAtMs = this.w.now;
    return true;
  }
  endForHealing(runId: string, reason: string, requeue: boolean): boolean {
    const run = this.runs.find((candidate) => candidate.runId === runId);
    if (run === undefined || run.ending) return false;
    this.ends.push({ runId, reason, requeue });
    run.ending = true;
    return true;
  }
  leftoverWorkDirs(): Array<{ project: string; ticket: string; workDir: string }> {
    return this.leftovers;
  }
  async cleanupLeftoverWorkDirs(): Promise<string[]> {
    if (!this.removable) return [];
    const removed = this.leftovers.map((leftover) => leftover.workDir);
    this.leftovers = [];
    return removed;
  }
}

class FakeGuard implements HealingGuard {
  progress = new Map<string, RunProgress>();
  stoppedRuns: string[] = [];
  commandsToStop = 1;
  leftover: Array<{ pid: number; comm: string; ageMs: number; processes: number }> = [];
  stoppedLeftovers = 0;
  async runProgress(): Promise<Map<string, RunProgress>> {
    return this.progress;
  }
  async stopLargestCommand(): Promise<{ runId: string | undefined; pid: number; rssMiB: number } | undefined> {
    return undefined;
  }
  async stopRunCommands(runId: string): Promise<number> {
    this.stoppedRuns.push(runId);
    return this.commandsToStop;
  }
  async leftoverProcesses(): Promise<Array<{ pid: number; comm: string; ageMs: number; processes: number }>> {
    return this.leftover;
  }
  async stopLeftovers(): Promise<number> {
    const count = this.leftover.length;
    this.stoppedLeftovers += count;
    this.leftover = [];
    return count;
  }
}

class IncidentProc implements ProcSource {
  signals: Array<[number, string]> = [];
  constructor(public entries: ProcEntry[]) {}
  async list(): Promise<ProcEntry[]> {
    return this.entries;
  }
  async cmdline(pid: number): Promise<string> {
    return pid === 201 ? 'vitest run --root / /tmp/vivi82-db/dump.test.ts' : `cmd-${pid}`;
  }
  signal(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
    this.signals.push([pid, signal]);
  }
  async setOomScoreAdj(): Promise<void> {
    return undefined;
  }
}

function entry(pid: number, ppid: number, rssMiB: number, comm = 'node'): ProcEntry {
  return { pid, ppid, uid: COORD_UID, comm, rssBytes: rssMiB * MIB, startTicks: pid * 10, ageMs: 50 * MINUTE, cpuTicks: 0, childCpuTicks: 0 };
}

test('2026-12-06 replay: a coordinator command filling memory is stopped, then its run, the ticket goes back to Ready, dispatch is held, and Bullpen stays responsive (BULLPEN-70)', async () => {
  const w = world();
  const proc = new IncidentProc([entry(100, 1, 250, 'claude'), entry(200, 100, 5, 'bash'), entry(201, 200, 1700)]);
  const root: GuardRoot = { pid: 100, runId: 'run-1', project: 'vivi', ticket: 'VIVI-82', agent: 'coord-vivi', directive: 0 };
  const guardEvents: NewEvent[] = [];
  const guard = new ResourceGuard({
    proc,
    limits: async () => ({ memoryCapBytes: 5 * GIB, commandMaxMs: 45 * MINUTE }),
    roots: () => [root],
    coordUids: [COORD_UID],
    selfPid: 7,
    notify: async () => undefined,
    record: (event) => guardEvents.push(event),
    killGraceMs: 5,
  });
  const supervisor = new FakeSupervisor(w);
  supervisor.runs = [activity('run-1')];
  let usage: MemoryUsage = { usedBytes: Math.round(0.99 * 6 * GIB), limitBytes: 6 * GIB };
  const retried = new Set<string>();
  const condition = memoryCondition({
    usage: async () => usage,
    guard,
    supervisor,
    retriedBefore: (ticket) => retried.has(ticket),
    thresholdPercent: 90,
    recoverPercent: 80,
    sustainChecks: 3,
    cooldownMs: 2 * MINUTE,
  });
  const healer = healerFor(w, condition);
  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 0);
  try {
    await minutes(w, healer, 2);
    assert.equal(proc.signals.length, 0, 'two minutes over the threshold is not yet trouble');
    await minutes(w, healer, 1);
    await guard.settled();
    assert.deepEqual(proc.signals.filter(([, signal]) => signal === 'SIGTERM').map(([pid]) => pid).sort(), [200, 201], 'the incident command was stopped (SIGTERM to its whole subtree)');
    const stop = guardEvents.find((event) => event.payload['action'] === 'sigterm');
    assert.equal(stop?.payload['reason'], 'healing');
    assert.equal(stop?.payload['command'], 'cmd-200');
    assert.match(String(stop?.payload['why']), /memory stayed high \(99% of 6144 MiB\)/);
    assert.equal(healer.holdReason(), undefined, 'stopping one command does not hold dispatch');
    await minutes(w, healer, 2);
    assert.deepEqual(supervisor.ends, [{ runId: 'run-1', reason: 'container memory stayed high (99% of 6144 MiB) after its largest command was stopped', requeue: true }]);
    assert.match(healer.holdReason() ?? '', /^memory: container memory at 99%/);
    assert.deepEqual(w.notices, ['Self-check (memory): vivi VIVI-82: stopped the run and returned the ticket to Ready; dispatch held until memory recovers']);
    usage = { usedBytes: 2 * GIB, limitBytes: 6 * GIB };
    await minutes(w, healer, 1);
    assert.equal(healer.holdReason(), undefined);
    assert.deepEqual(actions(w), ['detected', 'fix:stop_largest_command', 'fix:stop_run', 'recovered']);
    const stopRun = w.events.find((event) => event.payload['fix'] === 'stop_run');
    assert.equal(stopRun?.payload['retried'], true);
    assert.equal(stopRun?.ticket, 'VIVI-82', 'the fix event names the ticket, so the 24 h retry limit can find it');
    assert.equal(stopRun?.project, 'vivi');
    assert.ok(ticks > 0);
  } finally {
    clearInterval(ticker);
  }
});

test('memory: a ticket memory already sent back once is blocked with the cause instead of retried', async () => {
  const w = world();
  const supervisor = new FakeSupervisor(w);
  supervisor.runs = [activity('run-2')];
  const guard = new FakeGuard();
  guard.progress.set('run-2', { commands: 1, cpuTicks: 0, rssBytes: 900 * MIB });
  const condition = memoryCondition({
    usage: async () => ({ usedBytes: 95, limitBytes: 100 }),
    guard,
    supervisor,
    retriedBefore: () => true,
    thresholdPercent: 90,
    recoverPercent: 80,
    sustainChecks: 1,
    cooldownMs: 2 * MINUTE,
  });
  const healer = healerFor(w, condition);
  await minutes(w, healer, 2);
  assert.deepEqual(supervisor.ends.map((end) => end.requeue), [false]);
  assert.match(supervisor.ends[0]?.reason ?? '', /again after a retry$/);
  assert.match(w.notices[0] ?? '', /blocked the ticket \(memory sent it back once already\)/);
});

function stallSetup(): { w: World; supervisor: FakeSupervisor; guard: FakeGuard; healer: Healer } {
  const w = world();
  const supervisor = new FakeSupervisor(w);
  supervisor.runs = [activity('run-1', { lastOutputAtMs: w.now })];
  const guard = new FakeGuard();
  guard.progress.set('run-1', { commands: 1, cpuTicks: 0, rssBytes: 0 });
  const condition = stalledRunCondition({ supervisor, guard, now: () => w.now, quietMs: 30 * MINUTE, minCpuTicks: 100, cooldownMs: 5 * MINUTE });
  return { w, supervisor, guard, healer: healerFor(w, condition) };
}

test('stall: a healthy 50-minute test run with no output but steady CPU is never touched', async () => {
  const { w, supervisor, guard, healer } = stallSetup();
  let cpu = 0;
  await minutes(w, healer, 50, () => {
    cpu += 3000;
    guard.progress.set('run-1', { commands: 1, cpuTicks: cpu, rssBytes: 0 });
  });
  assert.deepEqual(actions(w), []);
  assert.deepEqual(guard.stoppedRuns, []);
  assert.deepEqual(supervisor.restarts, []);
});

test('stall: 15-minute deploy waits (no output, almost no CPU) are never touched', async () => {
  const { w, supervisor, guard, healer } = stallSetup();
  const run = supervisor.runs[0];
  assert.ok(run !== undefined);
  for (let deploy = 0; deploy < 3; deploy += 1) {
    await minutes(w, healer, 15);
    run.lastOutputAtMs = w.now;
  }
  assert.deepEqual(actions(w), []);
  assert.deepEqual(guard.stoppedRuns, []);
});

test('stall: a run with no output and no progress has its command stopped, then is restarted once, then blocked when it stalls again', async () => {
  const { w, supervisor, guard, healer } = stallSetup();
  await minutes(w, healer, 30);
  assert.deepEqual(guard.stoppedRuns, [], 'not before a full 30-minute window');
  await minutes(w, healer, 1);
  assert.deepEqual(guard.stoppedRuns, ['run-1']);
  await minutes(w, healer, 5);
  assert.equal(supervisor.restarts.length, 1);
  assert.match(supervisor.restarts[0]?.reason ?? '', /^vivi VIVI-82: no output for 3\d min and 0\.0 s of command CPU/);
  assert.deepEqual(w.notices, ['Self-check (stalled_run): vivi VIVI-82: restarted the coordinator in the same worktree (its one retry)']);
  guard.commandsToStop = 0;
  await minutes(w, healer, 32);
  assert.deepEqual(supervisor.ends, [{ runId: 'run-1', reason: supervisor.ends[0]?.reason ?? '', requeue: false }]);
  assert.match(supervisor.ends[0]?.reason ?? '', /^stalled again after its one restart: /);
  assert.match(w.notices[1] ?? '', /ended the run and blocked the ticket/);
  assert.deepEqual(actions(w), ['detected', 'fix:stop_commands', 'fix:restart_or_block', 'recovered', 'detected', 'fix:stop_commands', 'fix:restart_or_block']);
});

test('stall: a run without a live coordinator process (setup) is not judged', async () => {
  const { w, guard, healer } = stallSetup();
  guard.progress.clear();
  await minutes(w, healer, 40);
  assert.deepEqual(actions(w), []);
});

test('BULLPEN command gate: a run whose command is waiting for its turn is not judged as stalled', async () => {
  const w = world();
  const supervisor = new FakeSupervisor(w);
  supervisor.runs = [activity('run-1', { lastOutputAtMs: w.now })];
  const guard = new FakeGuard();
  guard.progress.set('run-1', { commands: 1, cpuTicks: 0, rssBytes: 0 });
  const healer = healerFor(w, stalledRunCondition({ supervisor, guard, awaitingTurn: (runId) => runId === 'run-1', now: () => w.now, quietMs: 30 * MINUTE, minCpuTicks: 100, cooldownMs: 5 * MINUTE }));
  await minutes(w, healer, 60);
  assert.deepEqual(actions(w), []);
});

test('leftovers: leftover processes and work dirs from ended runs are cleaned up after two checks', async () => {
  const w = world();
  const supervisor = new FakeSupervisor(w);
  supervisor.leftovers = [{ project: 'vivi', ticket: 'VIVI-3', workDir: '/data/repos/vivi--VIVI-3' }];
  const guard = new FakeGuard();
  guard.leftover = [{ pid: 400, comm: 'sleep', ageMs: 20 * MINUTE, processes: 1 }];
  const healer = healerFor(w, leftoversCondition({ supervisor, guard, minProcessAgeMs: 10 * MINUTE, cooldownMs: 10 * MINUTE }));
  await minutes(w, healer, 1);
  assert.equal(guard.stoppedLeftovers, 0);
  await minutes(w, healer, 2);
  assert.equal(guard.stoppedLeftovers, 1);
  assert.deepEqual(supervisor.leftovers, []);
  assert.deepEqual(actions(w), ['detected', 'fix:clean_up', 'recovered']);
  assert.match(String(w.events.find((event) => event.payload['fix'] === 'clean_up')?.payload['detail']), /stopped 1 leftover process group\(s\), removed 1 leftover work dir\(s\)/);
  assert.deepEqual(w.notices, []);
});

test('leftovers: processes are not judged while a run is active; a work dir that stays is reported to Kevin', async () => {
  const w = world();
  const supervisor = new FakeSupervisor(w);
  supervisor.runs = [activity('run-9')];
  supervisor.leftovers = [{ project: 'vivi', ticket: 'VIVI-3', workDir: '/data/repos/vivi--VIVI-3' }];
  supervisor.removable = false;
  const guard = new FakeGuard();
  guard.leftover = [{ pid: 400, comm: 'node', ageMs: 20 * MINUTE, processes: 1 }];
  const healer = healerFor(w, leftoversCondition({ supervisor, guard, minProcessAgeMs: 10 * MINUTE, cooldownMs: 10 * MINUTE }));
  await minutes(w, healer, 14);
  assert.equal(guard.stoppedLeftovers, 0, 'a run is active: an orphan may be its own background process');
  assert.deepEqual(actions(w), ['detected', 'fix:clean_up', 'gave_up']);
  assert.match(w.notices[0] ?? '', /^Self-check gave up on leftovers after clean_up: 0 leftover process group\(s\) and 1 leftover work dir\(s\): vivi--VIVI-3/);
});

test('disk: nearly full is pruned first; still full holds dispatch and alerts Kevin; room again lifts the hold', async () => {
  const w = world();
  let used = 95;
  let prunes = 0;
  const healer = healerFor(w, diskCondition({
    usage: async () => ({ usedBytes: used * GIB, totalBytes: 100 * GIB }),
    prune: async () => {
      prunes += 1;
      return 'pruned transcripts';
    },
    thresholdPercent: 90,
    recoverPercent: 85,
    cooldownMs: 10 * MINUTE,
  }));
  await minutes(w, healer, 1);
  assert.equal(prunes, 1);
  assert.equal(healer.holdReason(), undefined);
  await minutes(w, healer, 10);
  assert.match(healer.holdReason() ?? '', /^disk: data disk at 95%/);
  assert.match(w.notices[0] ?? '', /^Self-check gave up on disk after prune: data disk at 95% of 102400 MiB/);
  used = 88;
  await minutes(w, healer, 1);
  assert.match(healer.holdReason() ?? '', /^disk: data disk at 88%/, 'just under the threshold is not yet room again');
  used = 50;
  await minutes(w, healer, 1);
  assert.equal(healer.holdReason(), undefined);
  assert.equal(prunes, 1);
});

test('BULLPEN-737: a held memory or disk episode survives a reading that fails, and only a good reading lifts the hold', async () => {
  const thresholds = { thresholdPercent: 90, recoverPercent: 80, cooldownMs: MINUTE };
  const unreadable = async (): Promise<string> => { throw new Error('EIO'); };
  const cases: Array<[string, (w: World, used: () => number | undefined) => Condition]> = [
    ['memory', (w, used) => memoryCondition({
      ...thresholds, guard: new FakeGuard(), supervisor: new FakeSupervisor(w), retriedBefore: () => false, sustainChecks: 1,
      usage: async () => {
        const usedBytes = used();
        return usedBytes === undefined ? cgroupMemoryUsage(unreadable) : { usedBytes, limitBytes: 100 };
      },
    })],
    ['disk', (_w, used) => diskCondition({
      ...thresholds, prune: async () => 'pruned',
      usage: async () => {
        const usedBytes = used();
        return usedBytes === undefined ? diskUsage('/definitely/not/here') : { usedBytes, totalBytes: 100 };
      },
    })],
  ];
  for (const [id, build] of cases) {
    const w = world();
    let used: number | undefined = 99;
    const healer = healerFor(w, build(w, () => used));
    await minutes(w, healer, 3);
    const held = healer.holdReason();
    assert.match(held ?? '', new RegExp(`^${id}: .* at 99%`), id);
    used = undefined;
    await minutes(w, healer, 1);
    assert.equal(healer.holdReason(), held, `${id}: one failed reading keeps the hold`);
    assert.equal(actions(w).includes('recovered'), false, `${id}: a failed reading is not a recovery`);
    const errors = w.events.filter((event) => event.kind === 'error').map((event) => [event.payload['stage'], event.payload['condition'], String(event.payload['message']).split(':')[0]]);
    assert.deepEqual(errors, [['healing_detect', id, `could not check ${id}`]], id);
    used = 85;
    await minutes(w, healer, 1);
    assert.match(healer.holdReason() ?? '', /at 85%/, `${id}: still above the recovery level after the failed reading`);
    used = 50;
    await minutes(w, healer, 1);
    assert.equal(healer.holdReason(), undefined, `${id}: a good reading with room lifts the hold`);
    assert.equal(actions(w).at(-1), 'recovered', id);
  }
});

test('BULLPEN-852: memory checks that cannot read the file cache stop no command, end no run and hold nothing', async () => {
  const w = world();
  const supervisor = new FakeSupervisor(w);
  supervisor.runs = [activity('run-1')];
  let commandStops = 0;
  const guard = Object.assign(new FakeGuard(), {
    stopLargestCommand: async () => { commandStops += 1; return { runId: 'run-1', pid: 200, rssMiB: 512 }; },
  });
  const sizes = new Map([['memory.max', '100'], ['memory.current', '95'], ['memory.stat', 'anon 10\n']]);
  const healer = healerFor(w, memoryCondition({
    usage: () => cgroupMemoryUsage(async (path) => sizes.get(path.split('/').at(-1) ?? '') ?? ''),
    guard, supervisor, retriedBefore: () => false, thresholdPercent: 90, recoverPercent: 80, sustainChecks: 3, cooldownMs: 2 * MINUTE,
  }));
  await minutes(w, healer, 6);
  assert.equal(commandStops, 0);
  assert.deepEqual(supervisor.ends, []);
  assert.equal(healer.holdReason(), undefined);
  const errors = w.events.filter((event) => event.kind === 'error').map((event) => [event.payload['stage'], event.payload['message']]);
  assert.deepEqual(errors, [['healing_detect', 'could not check memory: memory.stat has no usable inactive_file']]);
});

test('unreachable: dispatch is held, probes back off, Kevin is alerted once while it stays down and once on recovery', async () => {
  const w = world();
  let workbenchUp = false;
  let workbenchProbes = 0;
  const healer = healerFor(w, unreachableCondition({
    services: [
      { name: 'Workbench', reachable: async () => { workbenchProbes += 1; return workbenchUp; } },
      { name: 'Keg', reachable: async () => true },
    ],
    now: () => w.now,
    failuresToDetect: 2,
    maxBackoffMs: 10 * MINUTE,
    alertAfterMs: 10 * MINUTE,
  }));
  await minutes(w, healer, 1);
  assert.equal(healer.holdReason(), undefined, 'one failed probe is not enough');
  await minutes(w, healer, 1);
  assert.match(healer.holdReason() ?? '', /^unreachable: Workbench unreachable/);
  await minutes(w, healer, 28);
  assert.equal(workbenchProbes, 6);
  assert.equal(w.notices.length, 1);
  assert.match(w.notices[0] ?? '', /^Self-check gave up on unreachable after hold_and_retry: Workbench unreachable/);
  workbenchUp = true;
  await minutes(w, healer, 10);
  assert.equal(healer.holdReason(), undefined);
  assert.deepEqual(w.notices.slice(1), ['Self-check: unreachable recovered (Workbench).']);
});

test('BULLPEN-268: services that go down together give one alert and one recovery; one that fails later gives its own', async () => {
  const w = world();
  const down = new Set(['Workbench', 'Keg']);
  const service = (name: string): { name: string; reachable: () => Promise<boolean> } => ({ name, reachable: async () => !down.has(name) });
  const healer = healerFor(w, unreachableCondition({
    services: ['Workbench', 'Keg', 'GitHub'].map(service), now: () => w.now, failuresToDetect: 2, maxBackoffMs: 10 * MINUTE, alertAfterMs: 10 * MINUTE,
  }));
  await minutes(w, healer, 12);
  assert.equal(w.notices.length, 1);
  assert.match(w.notices[0] ?? '', /Workbench unreachable .*; Keg unreachable .*probably one cause/);
  assert.equal(actions(w).filter((action) => action === 'gave_up').length, 2);
  down.add('GitHub');
  await minutes(w, healer, 20);
  assert.equal(w.notices.length, 2);
  assert.match(w.notices[1] ?? '', /: GitHub unreachable/);
  down.delete('Workbench');
  await minutes(w, healer, 12);
  assert.equal(w.notices.length, 2, 'Keg is still down');
  assert.match(healer.holdReason() ?? '', /^unreachable: /);
  down.delete('Keg');
  await minutes(w, healer, 12);
  assert.deepEqual(w.notices.slice(2), ['Self-check: unreachable recovered (Workbench, Keg).']);
});

test('loops: a stalled Telegram poll is restarted; still stalled, Bullpen exits for a restart only when enabled', async () => {
  const w = world();
  const restarts: string[] = [];
  let exits = 0;
  const loops = [
    { name: 'Telegram polling', lastOkAt: () => w.now - 6 * MINUTE, restart: () => restarts.push('telegram') },
    { name: 'scheduler', lastOkAt: () => w.now - 30_000, restart: () => restarts.push('scheduler') },
  ];
  const withExit = healerFor(w, loopStalledCondition({ loops, now: () => w.now, startedAt: w.now, maxAgeMs: 5 * MINUTE, cooldownMs: 3 * MINUTE, exit: () => { exits += 1; }, exitedRecently: () => false }));
  await minutes(w, withExit, 4);
  assert.deepEqual(restarts, ['telegram']);
  assert.equal(exits, 1);
  const w2 = world();
  const loops2 = [{ name: 'Telegram polling', lastOkAt: () => w2.now - 6 * MINUTE, lastFailure: () => 'getUpdates failed: TimeoutError', restart: () => undefined }];
  const withoutExit = healerFor(w2, loopStalledCondition({ loops: loops2, now: () => w2.now, startedAt: w2.now, maxAgeMs: 5 * MINUTE, cooldownMs: 3 * MINUTE }));
  await minutes(w2, withoutExit, 4);
  assert.match(w2.notices[0] ?? '', /^Self-check gave up on loop_stalled after restart_loop: Telegram polling loop silent for \d+ min \(getUpdates failed: TimeoutError\).*exit-on-stall is off/, 'BULLPEN-215: the alert names why polling fails');
});

test('loops: Bullpen does not exit again within the hour after an exit for a stalled loop', async () => {
  const w = world();
  let exits = 0;
  const loops = [{ name: 'scheduler', lastOkAt: () => undefined, restart: () => undefined }];
  const healer = healerFor(w, loopStalledCondition({ loops, now: () => w.now, startedAt: w.now - 10 * MINUTE, maxAgeMs: 5 * MINUTE, cooldownMs: 3 * MINUTE, exit: () => { exits += 1; }, exitedRecently: () => true }));
  await minutes(w, healer, 6);
  assert.equal(exits, 0);
  assert.deepEqual(actions(w), ['detected', 'fix:restart_loop', 'fix:exit_for_restart', 'gave_up']);
});

function insertRun(db: ReturnType<typeof openDatabase>, id: string, ticket: string, outcome: string, endedAt: Date, reason: string | undefined): void {
  db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome) VALUES (?, 'vivi', ?, 0, ?, ?, ?, ?)")
    .run(id, ticket, outcome, endedAt.toISOString(), endedAt.toISOString(), outcome);
  if (reason !== undefined) appendEvent(db, new Redactor(), { actor: 'coord', kind: 'blocked', project: 'vivi', ticket, payload: { runId: id, reason } });
}

test('repeat failure: three runs failing the same way mark the ticket blocked with the cause, once', async () => {
  const db = openDatabase(':memory:');
  const now = Date.now();
  insertRun(db, 'r1', 'VIVI-5', 'blocked', new Date(now - 3 * 3_600_000), 'npm test failed: 3 tests failed in src/a.test.ts (exit 1)');
  insertRun(db, 'r2', 'VIVI-5', 'blocked', new Date(now - 2 * 3_600_000), 'npm test failed: 4 tests failed in src/a.test.ts (exit 1)');
  insertRun(db, 'r3', 'VIVI-5', 'timed_out', new Date(now - 1 * 3_600_000), undefined);
  insertRun(db, 'r4', 'VIVI-5', 'blocked', new Date(now - 30 * 60_000), 'npm test failed: 7 tests failed in src/a.test.ts (exit 1)');
  insertRun(db, 'o1', 'VIVI-6', 'blocked', new Date(now - 3 * 3_600_000), 'tests failed');
  insertRun(db, 'o2', 'VIVI-6', 'blocked', new Date(now - 2 * 3_600_000), 'deploy failed');
  insertRun(db, 'o3', 'VIVI-6', 'blocked', new Date(now - 1 * 3_600_000), 'tests failed');
  const blocks: Array<{ ticket: string; reason: string }> = [];
  const redactor = new Redactor();
  const healer = new Healer({
    conditions: [repeatFailureCondition({
      db, now: () => Date.now(), failures: 3, windowMs: 7 * 24 * 3_600_000, since: 0, activeTickets: () => new Set(),
      block: async (_project, ticket, reason) => { blocks.push({ ticket, reason }); return 'marked blocked'; },
    })],
    record: (event) => appendEvent(db, redactor, event),
    notify: async () => undefined,
    now: () => Date.now(),
  });
  for (const [index, id] of ['w1', 'w2', 'w3'].entries()) {
    insertRun(db, id, 'VIVI-7', 'blocked', new Date(now - (3 - index) * 3_600_000), undefined);
    appendEvent(db, redactor, { actor: 'coord', kind: 'blocked', project: 'vivi', ticket: 'VIVI-7', payload: { runId: id, reason: 'BENCH-441: merged, waits for a release', cause: 'release', shipsOnRelease: true } });
  }
  await healer.check();
  assert.equal(blocks.length, 0, 'BENCH-441: release waits are not repeated failures');
  for (const [index, id] of ['u1', 'u2', 'u3'].entries()) {
    insertRun(db, id, 'VIVI-9', 'blocked', new Date(now - (3 - index) * 3_600_000), undefined);
    appendEvent(db, redactor, { actor: 'coord', kind: 'blocked', project: 'vivi', ticket: 'VIVI-9', payload: { runId: id, reason: 'claims it merged', cause: 'dependency' } });
  }
  await healer.check();
  assert.deepEqual(blocks.splice(0).map((block) => block.ticket), ['VIVI-9'], 'BENCH-441: an unverified merge claim still counts as a failure');
  insertRun(db, 'r5', 'VIVI-5', 'blocked', new Date(now - 20 * 60_000), 'npm test failed: 9 tests failed in src/a.test.ts (exit 1)');
  insertRun(db, 'r6', 'VIVI-5', 'blocked', new Date(now - 10 * 60_000), 'npm test failed: 1 tests failed in src/a.test.ts (exit 1)');
  await healer.check();
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.ticket, 'VIVI-5');
  assert.match(blocks[0]?.reason ?? '', /VIVI-5 failed 3 times in a row the same way \(blocked: npm test failed: # tests failed in src\/a\.test\.ts \(exit #\)\)/);
  await healer.check();
  await healer.check();
  assert.equal(blocks.length, 1, 'not blocked again until a newer run fails the same way three more times');
  assert.ok(listEvents(db, 0, 100).some((event) => event.kind === 'healing' && event.payload['action'] === 'fix' && event.ticket === 'VIVI-5'));
});

test('blockRepeatedTicket blocks with the cause and never touches a closed ticket', async () => {
  const updates: Array<{ id: string; version: number; patch: Record<string, unknown> }> = [];
  let status = 'ready';
  const workbench = {
    getTicketState: async (id: string) => ({ ticket: { id, projectId: 'vivi', title: '', description: '', acceptance: '', status, version: 4, labels: [], priority: 2, createdBy: '' }, blocker: undefined }),
    updateTicket: async (id: string, version: number, patch: Record<string, unknown>) => {
      updates.push({ id, version, patch });
      return (await workbench.getTicketState(id)).ticket;
    },
  };
  assert.match(await blockRepeatedTicket(workbench as never, 'VIVI-5', 'failed 3 times', 1_000_000_000, () => undefined), /marked the ticket blocked/);
  assert.deepEqual(updates[0], {
    id: 'VIVI-5', version: 4,
    patch: { status: 'blocked', labels: ['bullpen-capped'], blocker: { cause: 'resource', reason: "Bullpen's self-check stopped retrying: failed 3 times", check_after: 1_000_000 + 7 * 24 * 60 * 60, resolution: { owner: 'agent', action: 'Waits until the ticket\'s description or acceptance is edited, which removes the cap label', condition: { kind: 'hold_cleared', label: 'bullpen-capped' } } } },
  });
  status = 'done';
  assert.match(await blockRepeatedTicket(workbench as never, 'VIVI-5', 'x', 0, () => undefined), /left alone: the ticket is done/);
  status = 'blocked';
  const capped: string[] = [];
  assert.match(await blockRepeatedTicket(workbench as never, 'VIVI-5', 'x', 0, (fingerprint) => capped.push(fingerprint)), /added the cap label to the blocked ticket/);
  assert.equal(capped.length, 1, 'the cap is recorded for an already-blocked ticket');
  assert.deepEqual(updates[1]?.patch, { labels: ['bullpen-capped'] }, 'an already-blocked ticket keeps its blocker; only the cap label is added');
  assert.equal(updates.length, 2);
});

test('BULLPEN-711: capping a ticket that waited for results or a review says why, and a review that asks Kevin something is left alone', async () => {
  const lifted = { withdrawn: "Bullpen's self-check stopped retrying this ticket, so it no longer waits for a result." };
  for (const [status, asksForReview, expected] of [['waiting_for_results', false, [lifted]], ['review', false, [lifted]], ['review', true, []], ['ready', false, [undefined]]] as const) for (const labelsUnreadable of [false, true]) {
    const updates: Record<string, unknown>[] = [];
    const ticket = { ...(labelsUnreadable ? { labelsUnreadable } : {}), id: 'VIVI-5', projectId: 'vivi', title: '', description: '', acceptance: '', status, version: 4, labels: [], priority: 2, createdBy: '' };
    const workbench = {
      getTicketState: async () => ({ ticket, blocker: undefined, ...(asksForReview ? { asksForReview } : {}) }),
      updateTicket: async (_id: string, _version: number, patch: Record<string, unknown>) => { updates.push(patch); return ticket; },
    };
    await blockRepeatedTicket(workbench, 'VIVI-5', 'failed 3 times', 0, () => undefined);
    assert.deepEqual(updates.map((patch) => patch['off_kevin_list']), expected, `${status}, asks: ${asksForReview}, labels unreadable: ${labelsUnreadable}`);
  }
});

test('healedRecently finds the self-check\'s retry of a ticket for a condition', () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  appendEvent(db, redactor, { actor: 'bullpen', kind: 'healing', ticket: 'VIVI-82', payload: { condition: 'memory', action: 'fix', retried: true } });
  const since = new Date(Date.now() - 60_000).toISOString();
  assert.equal(healedRecently(db, 'VIVI-82', 'memory', since), true);
  assert.equal(healedRecently(db, 'VIVI-82', 'stalled_run', since), false);
  assert.equal(healedRecently(db, 'VIVI-83', 'memory', since), false);
});

test('repeat failure: a Workbench write that fails is retried as a give-up alert, not forgotten', async () => {
  const db = openDatabase(':memory:');
  const now = Date.now();
  for (const [index, id] of ['f1', 'f2', 'f3'].entries()) insertRun(db, id, 'VIVI-7', 'setup_failed', new Date(now - (3 - index) * 3_600_000), 'git fetch failed');
  const redactor = new Redactor();
  const notices: string[] = [];
  const healer = new Healer({
    conditions: [repeatFailureCondition({
      db, now: () => Date.now(), failures: 3, windowMs: 7 * 24 * 3_600_000, since: 0, activeTickets: () => new Set(),
      block: async () => { throw new Error('workbench unreachable'); },
    })],
    record: (event) => appendEvent(db, redactor, event),
    notify: async (text) => { notices.push(text); },
    now: () => Date.now(),
  });
  await healer.check();
  await healer.check();
  await healer.settled();
  assert.match(notices[0] ?? '', /^Self-check gave up on repeat_failure after block_ticket: VIVI-7 failed 3 times/);
});

test('buildHealer: off returns no healer; disabled conditions are left out', async () => {
  const { buildHealer } = await import('./build.js');
  const base = {
    db: openDatabase(':memory:'), record: () => undefined, notify: async () => undefined, supervisor: new FakeSupervisor(world()), guard: new FakeGuard(),
    workbench: { getTicketState: async () => { throw new Error('unused'); }, updateTicket: async () => { throw new Error('unused'); } },
    memoryUsage: async () => undefined, diskUsage: async () => ({ usedBytes: 10, totalBytes: 100 }), loops: [], exit: () => undefined,
    transcriptsDir: '/nonexistent', startedAt: 0, now: () => Date.now(), reachable: async () => true,
  };
  const config = (healing: unknown) => ({ workbenchUrl: 'http://wb.test', kegUrl: 'http://keg.test', healing }) as never;
  assert.equal(buildHealer({ ...base, config: config({ enabled: false, disabled: [], exitOnLoopStall: false }) }), undefined);
  assert.equal(buildHealer({ ...base, config: config(undefined) }), undefined);
  const events: NewEvent[] = [];
  const healer = buildHealer({ ...base, record: (event: NewEvent) => events.push(event), config: config({ enabled: true, disabled: ['unreachable', 'repeat_failure'], exitOnLoopStall: false }) });
  assert.ok(healer !== undefined);
  await healer.check();
  assert.deepEqual(events, [], 'a quiet, healthy container records nothing');
});

test('memory replay, second time: the retry limit reads the recorded fix event and blocks the ticket instead', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const w = world();
  const supervisor = new FakeSupervisor(w);
  let used = 99;
  const healer = new Healer({
    conditions: [memoryCondition({
      usage: async () => ({ usedBytes: used, limitBytes: 100 }), guard: new FakeGuard(), supervisor,
      retriedBefore: (ticket) => healedRecently(db, ticket, 'memory', new Date(Date.now() - 3_600_000).toISOString()),
      thresholdPercent: 90, recoverPercent: 80, sustainChecks: 1, cooldownMs: 0,
    })],
    record: (event) => appendEvent(db, redactor, event),
    notify: async () => undefined,
    now: () => w.now,
  });
  supervisor.runs = [activity('run-1')];
  await healer.check();
  await healer.check();
  used = 50;
  await healer.check();
  used = 99;
  supervisor.runs = [activity('run-2')];
  await healer.check();
  await healer.check();
  assert.deepEqual(supervisor.ends.map((end) => [end.runId, end.requeue]), [['run-1', true], ['run-2', false]]);
});

test('stall, real thresholds: a whole self-deploy (tests, 15 min reviewer, 15 min Keg wait, all silent after the tests) is never touched', async () => {
  const w = world();
  const supervisor = new FakeSupervisor(w);
  supervisor.runs = [activity('run-1', { lastOutputAtMs: w.now })];
  const guard = new FakeGuard();
  const t = HEALING_THRESHOLDS;
  const healer = healerFor(w, stalledRunCondition({ supervisor, guard, now: () => w.now, quietMs: t.stallQuietMs, minCpuTicks: t.stallMinCpuTicks, cooldownMs: t.stallCooldownMs }));
  let cpu = 0;
  for (let deploy = 0; deploy < 2; deploy += 1) {
    await minutes(w, healer, 2, () => { cpu += 6000; guard.progress.set('run-1', { commands: 1, cpuTicks: cpu, rssBytes: 0 }); });
    await minutes(w, healer, 30, () => { cpu += 1; guard.progress.set('run-1', { commands: 1, cpuTicks: cpu, rssBytes: 0 }); });
    const run = supervisor.runs[0];
    if (run !== undefined) run.lastOutputAtMs = w.now;
  }
  assert.deepEqual(actions(w), []);
  assert.deepEqual(guard.stoppedRuns, []);
});

test('repeat failure: runs that ended before the self-check started never count', async () => {
  const db = openDatabase(':memory:');
  const now = Date.now();
  for (const [index, id] of ['p1', 'p2', 'p3'].entries()) insertRun(db, id, 'VIVI-8', 'blocked', new Date(now - (4 - index) * 3_600_000), 'same failure');
  const blocks: string[] = [];
  const condition = repeatFailureCondition({
    db, now: () => Date.now(), failures: 3, windowMs: 7 * 24 * 3_600_000, since: now - 30 * 60_000, activeTickets: () => new Set(),
    block: async (_project, ticket) => { blocks.push(ticket); return 'blocked'; },
  });
  assert.deepEqual(await condition.detect(), []);
  assert.equal(blocks.length, 0);
});
