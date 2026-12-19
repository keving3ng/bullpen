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
import type { TicketState } from '../clients/workbench.js';
import { outageOf, outageReason, outageRetryRefusal, recordOutageFailure, retryOutageFailures } from '../outage-retry.js';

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

/** One check per simulated minute. */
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
  /** cleanupLeftoverWorkDirs removes them (false: a work dir whose unpushed commits could not be saved is kept). */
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

// ---- 1. memory: the 2026-12-06 replay ------------------------------------------------------------------------

/** A /proc with one run's `claude` (pid 100) and the incident's `vitest run --root /` command under it. */
class IncidentProc implements ProcSource {
  signals: Array<[number, string]> = [];
  /** The hog ignores SIGTERM until SIGKILL (as in the incident); with `survives` it ignores SIGKILL too (disk wait). */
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

test('2026-12-06 replay: a coordinator command filling memory is stopped, then its run, the ticket goes back to Ready, dispatch is held, and Bullpen stays responsive', async () => {
  const w = world();
  const proc = new IncidentProc([entry(100, 1, 250, 'claude'), entry(200, 100, 5, 'bash'), entry(201, 200, 1700)]);
  const root: GuardRoot = { pid: 100, runId: 'run-1', project: 'vivi', ticket: 'VIVI-82', agent: 'coord-vivi', directive: 0 };
  const guardEvents: NewEvent[] = [];
  const guard = new ResourceGuard({
    proc,
    // BULLPEN-70's own cap is not reached here (the container fills from elsewhere too): only the self-check acts.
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
  // Responsive: the event loop keeps turning during every check (nothing blocks it).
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
    // Memory stays high (the hog survived in disk wait): after the cooldown the run itself is stopped.
    await minutes(w, healer, 2);
    assert.deepEqual(supervisor.ends, [{ runId: 'run-1', reason: 'container memory stayed high (99% of 6144 MiB) after its largest command was stopped', requeue: true }]);
    assert.match(healer.holdReason() ?? '', /^memory: container memory at 99%/);
    assert.deepEqual(w.notices, ['Self-check (memory): vivi VIVI-82: stopped the run and returned the ticket to Ready; dispatch held until memory recovers']);
    // Memory recovers: the hold is lifted and the episode is recorded as recovered.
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
  // No command to stop (the first fix finds nothing), so the run is stopped at the next check.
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
    cpu += 3000; // 30 s of CPU a minute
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
  // Three self-deploys in a row: each waits 15 min on Keg in silence, then prints its result.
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
  // Still quiet after the cooldown: the coordinator is restarted in the same worktree (its one retry).
  await minutes(w, healer, 5);
  assert.equal(supervisor.restarts.length, 1);
  assert.match(supervisor.restarts[0]?.reason ?? '', /^vivi VIVI-82: no output for 3\d min and 0\.0 s of command CPU/);
  assert.deepEqual(w.notices, ['Self-check (stalled_run): vivi VIVI-82: restarted the coordinator in the same worktree (its one retry)']);
  // The fresh attempt stalls too: a new full window, its command stopped (none left: no wait), then the run is ended blocked.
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

// ---- 3. leftovers ------------------------------------------------------------------------------------------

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

// ---- 4. disk ----------------------------------------------------------------------------------------------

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

// ---- 5. unreachable ----------------------------------------------------------------------------------------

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
  // Probes at 0, 1, 3, 7, 15 and 25 min (1, 2, 4, 8, then 10 min apart), not 30.
  assert.equal(workbenchProbes, 6);
  assert.equal(w.notices.length, 1);
  assert.match(w.notices[0] ?? '', /^Self-check gave up on unreachable after hold_and_retry: Workbench unreachable/);
  workbenchUp = true;
  await minutes(w, healer, 10);
  assert.equal(healer.holdReason(), undefined);
  assert.deepEqual(w.notices.slice(1), ['Self-check: unreachable recovered (Workbench).']);
});

// ---- 6. stalled loops --------------------------------------------------------------------------------------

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

// ---- 7. same ticket failing the same way --------------------------------------------------------------------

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
  // Different failures each time: retrying may still help.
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
  // r4, r3, r2: r3 timed out, so the three latest are not the same failure.
  await healer.check();
  assert.equal(blocks.length, 0);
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
  assert.match(await blockRepeatedTicket(workbench as never, 'VIVI-5', 'failed 3 times'), /marked the ticket blocked/);
  assert.deepEqual(updates[0], {
    id: 'VIVI-5', version: 4,
    patch: { status: 'blocked', blocker: { cause: 'resource', reason: "Bullpen's self-check stopped retrying: failed 3 times", resolution: { owner: 'user', action: 'Fix the cause, then move the ticket back to Ready' } } },
  });
  status = 'done';
  assert.match(await blockRepeatedTicket(workbench as never, 'VIVI-5', 'x'), /left alone: the ticket is done/);
  status = 'blocked';
  assert.match(await blockRepeatedTicket(workbench as never, 'VIVI-5', 'x'), /left alone: the ticket is blocked/, 'an existing blocker (a question, an approval wait) is kept');
  assert.equal(updates.length, 1);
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
    memoryUsage: async () => undefined, diskUsage: async () => undefined, loops: [], exit: () => undefined,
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
  await healer.check(); // no command big enough to stop
  await healer.check(); // the run is stopped and its ticket returned to Ready
  used = 50;
  await healer.check(); // recovered
  used = 99;
  supervisor.runs = [activity('run-2')]; // the same ticket, dispatched again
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
  // Two minutes of tests (heavy CPU), then 30 min with almost none, twice in a row (a second self-deploy after a fix).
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

const OUTAGE_NOW = new Date('2026-12-18T15:00:00Z');

test('BULLPEN-193: only a GitHub network or 5xx failure, or the vault being down, counts as an outage', () => {
  for (const [message, expected] of [
    ['secret github-token: vault_unavailable', 'vault'], ['unable to access https://github.com/x.git: Could not resolve host: github.com', 'GitHub'],
    ['unable to access https://github.com/x.git: The requested URL returned error: 503', 'GitHub'], ['secret github-token: vault_secret_missing', undefined],
    ['secret github-token: vault_auth_failed', undefined], ['Invalid username or token. Authentication failed for https://github.com/x.git', undefined],
    ['npm ci failed: ETIMEDOUT registry.npmjs.org', undefined],
  ] as const) assert.equal(outageOf(message), expected, message);
});

test('BULLPEN-193: a blocked ticket in a protected project is never moved back to Ready by the outage retry', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const states = new Map<string, TicketState>();
  const updates: [string, Record<string, unknown>][] = [];
  const ticket = 'BENCH-7';
  states.set(ticket, {
    ticket: { id: ticket, projectId: 'bench', status: 'blocked', labels: [], version: 3 } as unknown as TicketState['ticket'],
    blocker: { cause: 'access_environment', reason: `Bullpen could not start the coordinator. ${outageReason('GitHub')}`, resolutionOwner: 'user' },
  });
  recordOutageFailure(db, redactor, { project: 'bench', ticket, runId: 'run-1', service: 'GitHub' });
  const deps = {
    db, redactor, now: () => OUTAGE_NOW, healthy: async () => true, isProtectedTicket: (ticket: TicketState['ticket']) => ticket.projectId === 'bench',
    workbench: {
      getTicketState: async (id: string) => states.get(id) ?? assert.fail(id),
      updateTicket: async (id: string, _version: number, patch: Record<string, unknown>) => {
        updates.push([id, patch]);
        return (states.get(id) ?? assert.fail(id)).ticket;
      },
    },
  };
  assert.deepEqual(await retryOutageFailures(deps), [], 'a protected project ticket stays blocked');
  assert.deepEqual(updates, [], 'no update is written');
});

test('BULLPEN-193: a run that failed only because GitHub was down is retried once the health check passes, with no question, at most twice; a security ticket never', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const states = new Map<string, TicketState>();
  const updates: [string, Record<string, unknown>][] = [];
  const fail = (ticket: string, runId: string, labels: string[] = []): void => {
    states.set(ticket, {
      ticket: { id: ticket, status: 'blocked', labels, version: 3 } as unknown as TicketState['ticket'],
      blocker: { cause: 'access_environment', reason: `Bullpen could not start the coordinator: Could not resolve host: github.com. ${outageReason('GitHub')}`, resolutionOwner: 'user' },
    });
    recordOutageFailure(db, redactor, { project: 'bullpen', ticket, runId, service: 'GitHub' });
  };
  let up = false;
  const deps = {
    db, redactor, now: () => OUTAGE_NOW, healthy: async () => up, isProtectedTicket: () => false,
    workbench: {
      getTicketState: async (id: string) => states.get(id) ?? assert.fail(id),
      updateTicket: async (id: string, _version: number, patch: Record<string, unknown>) => {
        updates.push([id, patch]);
        return (states.get(id) ?? assert.fail(id)).ticket;
      },
    },
  };
  fail('BULLPEN-1', 'run-1');
  fail('BULLPEN-2', 'run-9', ['security']);
  assert.match(outageRetryRefusal(db, 'bullpen-1', OUTAGE_NOW) ?? '', /^not sent: BULLPEN-1 failed only because GitHub was down/, 'no Retry? question');
  assert.deepEqual(await retryOutageFailures(deps), [], 'GitHub still down: nothing moves');
  up = true;
  const rounds: string[][] = [];
  for (const runId of ['run-2', 'run-3', 'run-4']) {
    rounds.push(await retryOutageFailures(deps));
    fail('BULLPEN-1', runId);
  }
  assert.deepEqual(rounds, [['BULLPEN-1'], ['BULLPEN-1'], []], 'retried twice, then left blocked');
  assert.deepEqual(updates, [['BULLPEN-1', { status: 'ready', blocker: null }], ['BULLPEN-1', { status: 'ready', blocker: null }]], 'the security ticket is never moved');
  assert.equal(outageRetryRefusal(db, 'BULLPEN-1', OUTAGE_NOW), undefined, 'after two retries Kevin may be asked');
});
