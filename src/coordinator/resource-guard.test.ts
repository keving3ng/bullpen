import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NewEvent } from '../store/events.js';
import { createCoordExec } from './coord-exec.js';
import {
  BULLPEN_HEADROOM_BYTES, containerMemoryLimit, MESSAGE_PREFIX, MIN_MEMORY_CAP_BYTES, memoryCapBytes, notifyCommand,
  createWorkerProcSource, parseProcEntry, realProcSource, ResourceGuard,
} from './resource-guard.js';
import type { GuardRoot, ProcEntry, ProcSource, ResourceGuardDeps, ResourceLimits } from './resource-guard.js';

const MIB = 1024 * 1024;
const MINUTE = 60_000;
const SELF_PID = 7;
/** Passed as `skip`: the real-process tests read /proc, which only Linux (and so CI and Jonas) has. Marker: scripts/run-tests.mjs. */
const NEEDS_LINUX_PROC = process.platform === 'linux' ? false : 'Linux only: reads /proc';
const COORD_UID = 1001;
const LIMITS: ResourceLimits = { memoryCapBytes: 1000 * MIB, commandMaxMs: 40 * MINUTE };
const ROOT: GuardRoot = { pid: 100, runId: 'run-1', project: 'vivi', ticket: 'VIVI-82', agent: 'coord-vivi', directive: 0 };

/** Pids 200-299 and 300-399 ending in 00 are shells (Bash tool calls), like 400 (an orphaned shell); the rest node. */
function proc(pid: number, ppid: number, rssMiB: number, ageMin = 1, uid = COORD_UID, startTicks = pid * 10, comm = pid % 100 === 0 && pid >= 200 ? 'bash' : 'node'): ProcEntry {
  return { pid, ppid, uid, comm, rssBytes: rssMiB * MIB, startTicks, ageMs: ageMin * MINUTE };
}

class FakeProc implements ProcSource {
  signals: Array<[number, string]> = [];
  oom: Array<[number, number]> = [];
  /** Signals and cmdline reads in order. */
  calls: string[] = [];
  constructor(public entries: ProcEntry[]) {}
  async list(): Promise<ProcEntry[]> {
    return this.entries;
  }
  async cmdline(pid: number): Promise<string> {
    this.calls.push(`cmdline:${pid}`);
    return pid === 201 ? 'vitest run --root / /tmp/vivi82-db/dump.test.ts' : `cmd-${pid}`;
  }
  signal(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
    this.calls.push(`${signal}:${pid}`);
    this.signals.push([pid, signal]);
  }
  async setOomScoreAdj(pid: number, _startTicks: number, value: number): Promise<void> {
    this.oom.push([pid, value]);
  }
}

interface Harness {
  guard: ResourceGuard;
  fake: FakeProc;
  events: NewEvent[];
  notes: Array<{ pid: number; uid: number; message: string }>;
  limitEvents: NewEvent[];
}

function harness(entries: ProcEntry[], overrides: Partial<ResourceGuardDeps> = {}): Harness {
  const fake = new FakeProc(entries);
  const events: NewEvent[] = [];
  const notes: Harness['notes'] = [];
  const limitEvents: NewEvent[] = [];
  const guard = new ResourceGuard({
    proc: fake,
    limits: async () => LIMITS,
    roots: () => [ROOT],
    coordUids: [COORD_UID],
    selfPid: SELF_PID,
    notify: async (pid, uid, message) => {
      notes.push({ pid, uid, message });
    },
    // The `limits` event (first pass, and on change) has its own test; the others look at stops only.
    record: (event) => {
      if (event.payload['action'] === 'limits') limitEvents.push(event);
      else events.push(event);
    },
    killGraceMs: 5,
    ...overrides,
  });
  return { guard, fake, events, notes, limitEvents };
}

/** Bullpen (7) -> claude (100) -> bash (200) -> vitest (201) and its worker (202); bash (300) -> rg (301). */
function tree(vitestMiB: number, vitestAgeMin = 1): ProcEntry[] {
  return [
    proc(1, 0, 1, 100, 0),
    proc(SELF_PID, 1, 150, 100, 0),
    proc(100, SELF_PID, 250, 50),
    proc(200, 100, 3, vitestAgeMin),
    proc(201, 200, vitestMiB, vitestAgeMin),
    proc(202, 201, 50, vitestAgeMin),
    proc(300, 100, 3, 2),
    proc(301, 300, 20, 2),
  ];
}

test('within the limits nothing is signalled or recorded', async () => {
  const h = harness(tree(300));
  await h.guard.check();
  assert.deepEqual(h.fake.signals, []);
  assert.deepEqual(h.events, []);
  assert.deepEqual(h.notes, []);
});

test('memory over the cap: the biggest command subtree gets the reason, SIGTERM, then SIGKILL; claude and other commands are spared', async () => {
  const h = harness(tree(1700));
  await h.guard.check();
  assert.deepEqual(h.notes.map((note) => [note.pid, note.uid]), [[200, COORD_UID]]);
  const message = h.notes[0]?.message ?? '';
  assert.ok(message.startsWith(MESSAGE_PREFIX));
  assert.match(message, /1753 MiB/);
  assert.match(message, /cap of 1000 MiB/);
  assert.match(message, /never point a test runner, watcher or search at \//);
  assert.deepEqual(h.fake.signals.map(([pid, signal]) => `${pid}:${signal}`).sort(), ['200:SIGTERM', '201:SIGTERM', '202:SIGTERM']);
  const [event] = h.events;
  assert.equal(event?.kind, 'resource_limit');
  assert.equal(event?.actor, 'coord-vivi');
  assert.equal(event?.project, 'vivi');
  assert.equal(event?.ticket, 'VIVI-82');
  assert.equal(event?.payload['reason'], 'memory');
  assert.equal(event?.payload['action'], 'sigterm');
  assert.equal(event?.payload['runId'], 'run-1');
  assert.equal(event?.payload['command'], 'cmd-200');
  assert.equal(event?.payload['capMiB'], 1000);
  assert.equal(event?.payload['notified'], true);
  // The processes ignored SIGTERM (still listed): SIGKILL after the grace period, recorded too.
  await h.guard.settled();
  assert.deepEqual(h.fake.signals.filter(([, signal]) => signal === 'SIGKILL').map(([pid]) => pid).sort(), [200, 201, 202]);
  assert.equal(h.events[1]?.payload['action'], 'sigkill');
  assert.equal(h.fake.signals.some(([pid]) => pid === 100 || pid === SELF_PID || pid === 300 || pid === 301), false);
});

test('a command being stopped is not stopped twice and does not get a second command killed for its memory', async () => {
  const h = harness(tree(1700), { killGraceMs: 300 });
  await h.guard.check();
  await h.guard.check();
  assert.equal(h.events.length, 1);
  assert.equal(h.fake.signals.filter(([pid]) => pid === 300 || pid === 301).length, 0);
  await h.guard.stop();
});

test('a command past the time limit is stopped whatever its memory, and the message names the limit', async () => {
  const h = harness(tree(100, 57));
  await h.guard.check();
  assert.match(h.notes[0]?.message ?? '', /ran 57 min, over Bullpen's limit of 40 min/, 'breachMessage names the time in minutes');
  assert.equal(h.events[0]?.payload['reason'], 'time');
  assert.equal(h.events[0]?.payload['ageMin'], 57);
  assert.deepEqual(h.fake.signals.map(([pid]) => pid).sort(), [200, 201, 202]);
});

test('a command that survives SIGKILL (disk wait) is not stopped or recorded again, nor counted against the others', async () => {
  const h = harness(tree(1700));
  await h.guard.check();
  await h.guard.settled();
  assert.equal(h.events.length, 2);
  h.fake.signals = [];
  // Still listed after SIGKILL: no new stop, and its memory does not get the rg command (300) stopped.
  await h.guard.check();
  assert.deepEqual(h.fake.signals, []);
  assert.equal(h.events.length, 2);
  // Once it is gone, a new breach by the same pid with another start time is a new command.
  h.fake.entries = [...tree(100).filter((entry) => entry.pid < 200 || entry.pid >= 300), proc(200, 100, 3, 1, COORD_UID, 5), proc(201, 200, 1700, 1, COORD_UID, 6)];
  await h.guard.check();
  assert.equal(h.events.length, 3);
  await h.guard.settled();
});

test('SIGKILL only reaches processes still alive with the same start time (no pid reuse), plus children they started since', async () => {
  const h = harness(tree(100, 57));
  await h.guard.check();
  // 201 exited and its pid was reused; 202 is still there and started 203.
  h.fake.entries = [proc(100, SELF_PID, 250, 50), proc(201, 1, 10, 0, COORD_UID, 99_999), proc(202, 1, 50, 57), proc(203, 202, 5, 0)];
  h.fake.signals = [];
  await h.guard.settled();
  assert.deepEqual(h.fake.signals.map(([pid, signal]) => `${pid}:${signal}`).sort(), ['202:SIGKILL', '203:SIGKILL']);
});

test('no SIGKILL and no second event when the command is gone after SIGTERM', async () => {
  const h = harness(tree(100, 57));
  await h.guard.check();
  h.fake.entries = [proc(100, SELF_PID, 250, 50)];
  await h.guard.settled();
  assert.equal(h.fake.signals.filter(([, signal]) => signal === 'SIGKILL').length, 0);
  assert.equal(h.events.length, 1);
});

test('orphaned coordinator processes count and are stopped, and so does anything else of a coordinator uid outside the run trees', async () => {
  const entries = [
    ...tree(100),
    // A vitest left behind by an ended run (reparented to tini) and its worker.
    proc(400, 1, 900, 70),
    proc(401, 400, 100, 70),
    // A coordinator-uid tree under Bullpen with no pinned claude (e.g. a stuck git of Bullpen's own): not exempt.
    proc(500, SELF_PID, 900, 70),
    // Another uid entirely.
    proc(600, 1, 900, 70, 0),
  ];
  const h = harness(entries);
  await h.guard.check();
  assert.deepEqual(h.fake.signals.map(([pid]) => pid).sort(), [400, 401, 500]);
  assert.equal(h.events[0]?.payload['orphan'], true);
  assert.equal(h.events[0]?.actor, 'bullpen');
  assert.equal(h.events[0]?.project, undefined);
});

test('a notify that never settles does not hold up the stop', async () => {
  const h = harness(tree(100, 57), { notify: () => new Promise(() => undefined), notifyWaitMs: 5 });
  await h.guard.check();
  assert.equal(h.events[0]?.payload['notified'], false);
  assert.equal(h.fake.signals.length, 3);
});

test('oom_score_adj: claude 500 and each command root 1000, once each', async () => {
  const h = harness(tree(100));
  await h.guard.check();
  await h.guard.check();
  assert.deepEqual(h.fake.oom, [[100, 500], [200, 1000], [300, 1000]]);
});

test('a cmdline read that hangs never holds up SIGTERM and falls back to comm', async () => {
  const hung = harness(tree(100, 57));
  hung.fake.cmdline = () => new Promise(() => undefined);
  await hung.guard.check();
  assert.equal(hung.fake.signals.filter(([, signal]) => signal === 'SIGTERM').length, 3);
  assert.equal(hung.events[0]?.payload['command'], 'bash');
});

test('the time limit applies to every command: one that exec\'d in place (node under claude) and a non-shell orphan', async () => {
  const h = harness([...tree(100), proc(250, 100, 80, 90), proc(450, 1, 80, 90)]);
  await h.guard.check();
  assert.deepEqual(h.fake.signals.map(([pid]) => pid).sort(), [250, 450]);
  assert.deepEqual(h.events.map((event) => event.payload['reason']), ['time', 'time']);
});

test('a run\'s claude is pinned by start time: a reused pid after claude exited is not treated as that run', async () => {
  const h = harness(tree(100));
  await h.guard.check();
  // claude 100 exited, the pid was reused by an unrelated root process with an old child.
  h.fake.entries = [proc(SELF_PID, 1, 150, 100, 0), proc(100, 1, 10, 0, 0, 77), proc(260, 100, 10, 90, 0)];
  await h.guard.check();
  assert.deepEqual(h.fake.signals, []);
});

test('a run\'s next attempt (a new claude, a new pid) is pinned afresh: never treated as an orphan or stopped', async () => {
  let roots: GuardRoot[] = [ROOT];
  const h = harness(tree(100), { roots: () => roots });
  await h.guard.check();
  // Attempt 2: claude 150, old and big, with an old big command; attempt 1's claude is gone.
  roots = [{ ...ROOT, pid: 150 }];
  h.fake.entries = [proc(SELF_PID, 1, 150, 100, 0), proc(150, SELF_PID, 400, 90, COORD_UID, 1500, 'claude'), proc(160, 150, 1000, 90)];
  await h.guard.check();
  assert.deepEqual(h.fake.signals.filter(([, signal]) => signal === 'SIGTERM').map(([pid]) => pid), [160]);
  assert.equal(h.events[0]?.payload['runId'], 'run-1');
});

test('a claude Bullpen spawned that no run lists yet is a root, never a command: oom 500, only its commands are limited', async () => {
  const entries = [proc(SELF_PID, 1, 150, 100, 0), proc(110, SELF_PID, 300, 90, COORD_UID, 1100, 'claude'), proc(210, 110, 10, 90)];
  const h = harness(entries, { roots: () => [] });
  await h.guard.check();
  assert.deepEqual(h.fake.signals.filter(([, signal]) => signal === 'SIGTERM').map(([pid]) => pid), [210]);
  assert.deepEqual(h.fake.oom, [[110, 500], [210, 1000]]);
  assert.equal(h.events[0]?.payload['orphan'], true);
});

test('a process that exited and had its pid reused while notify ran is not sent SIGTERM', async () => {
  const h = harness(tree(100, 57));
  const fake = h.fake;
  const original = tree(100, 57);
  let calls = 0;
  fake.list = async () => {
    calls += 1;
    // First list: the tree. Second (just before SIGTERM): 202 was replaced by another process with the same pid.
    return calls === 1 ? original : original.map((entry) => (entry.pid === 202 ? { ...entry, startTicks: 1 } : entry));
  };
  await h.guard.check();
  assert.deepEqual(fake.signals.filter(([, signal]) => signal === 'SIGTERM').map(([pid]) => pid).sort(), [200, 201]);
});

test('when Bullpen is PID 1 nothing is exempted as its own command: an orphan reparented to it is still limited', async () => {
  const h = harness([proc(1, 0, 150, 100, 0), proc(100, 1, 250, 50), proc(470, 1, 10, 90, COORD_UID, 4700, 'node')], { selfPid: 1 });
  await h.guard.check();
  assert.deepEqual(h.fake.signals.map(([pid]) => pid), [470]);
});

test('over the cap with no command of at least 256 MiB: nothing is stopped, one action none event per episode', async () => {
  const roots: GuardRoot[] = [100, 110, 120, 130, 140].map((pid, index) => ({ ...ROOT, pid, runId: `run-${index}` }));
  const entries = [proc(SELF_PID, 1, 150, 100, 0), ...roots.map((root) => proc(root.pid, SELF_PID, 250, 10)), proc(200, 100, 100, 1)];
  const h = harness(entries, { roots: () => roots });
  await h.guard.check();
  await h.guard.check();
  assert.deepEqual(h.fake.signals, []);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0]?.payload['action'], 'none');
  assert.equal(h.events[0]?.payload['runs'], 5);
  // Under the cap again, then over again: a new episode.
  h.fake.entries = entries.slice(0, 3);
  await h.guard.check();
  h.fake.entries = entries;
  await h.guard.check();
  assert.equal(h.events.length, 2);
});

test('children that outlive their stopped parent (reparented) are not stopped or recorded a second time as an orphan', async () => {
  const h = harness(tree(100, 57), { killGraceMs: 300 });
  await h.guard.check();
  // 200 died; 201 and 202 (members of the command being stopped) were reparented to tini.
  h.fake.entries = [proc(1, 0, 1, 100, 0), proc(SELF_PID, 1, 150, 100, 0), proc(100, SELF_PID, 250, 50), proc(201, 1, 100, 57), proc(202, 201, 50, 57)];
  h.fake.signals = [];
  await h.guard.check();
  assert.equal(h.fake.signals.length, 0);
  assert.equal(h.events.length, 1);
  await h.guard.settled();
  assert.deepEqual(h.fake.signals.map(([pid, signal]) => `${pid}:${signal}`).sort(), ['201:SIGKILL', '202:SIGKILL']);
  await h.guard.check();
  assert.equal(h.events.filter((event) => event.payload['action'] === 'sigterm').length, 1);
});

test('the cap is the container limit minus Bullpen\'s headroom, an explicit value, or the floor', async () => {
  assert.equal(memoryCapBytes(undefined, 2048 * MIB), 2048 * MIB - BULLPEN_HEADROOM_BYTES);
  assert.equal(memoryCapBytes(1024, 2048 * MIB), 1024 * MIB);
  // An explicit value above the container-derived cap is clamped: it can never switch the cap off.
  assert.equal(memoryCapBytes(8192, 2048 * MIB), 2048 * MIB - BULLPEN_HEADROOM_BYTES);
  assert.equal(memoryCapBytes(undefined, 600 * MIB), MIN_MEMORY_CAP_BYTES);
  assert.deepEqual(await containerMemoryLimit(async () => '2147483648\n', 8 * 1024 * MIB), { bytes: 2048 * MIB, source: 'cgroup' });
  assert.deepEqual(await containerMemoryLimit(async () => 'max\n', 8 * 1024 * MIB), { bytes: 8 * 1024 * MIB, source: 'host' });
  assert.deepEqual(await containerMemoryLimit(async () => {
    throw new Error('ENOENT');
  }, 4096 * MIB), { bytes: 4096 * MIB, source: 'host' });
});

test('parseProcEntry reads ppid, uid, VmRSS and start time (a comm with spaces and parens included)', () => {
  const status = 'Name:\tvitest\nPPid:\t200\nUid:\t1001\t1001\t1001\t1001\nVmRSS:\t  1740800 kB\n';
  // State, ppid, 9 more fields, then utime 30, stime 12, cutime 5, cstime 3 (BULLPEN-73), more, starttime 12345.
  const fields = ['S', '200', ...Array.from({ length: 9 }, () => '0'), '30', '12', '5', '3', ...Array.from({ length: 4 }, () => '0'), '12345', '0', '0'];
  const stat = `201 (node (vitest) x) ${fields.join(' ')}`;
  assert.deepEqual(parseProcEntry(201, status, stat, 200), { pid: 201, ppid: 200, uid: 1001, comm: 'node (vitest) x', rssBytes: 1740800 * 1024, startTicks: 12345, ageMs: 76_550, cpuTicks: 42, childCpuTicks: 8 });
  assert.equal(parseProcEntry(2, 'Name:\tkthreadd\nPPid:\t0\nUid:\t0\t0\t0\t0\n', stat, 200)?.rssBytes, 0);
});

test('the limits in force are recorded at the first pass and again only when they change', async () => {
  let limits: ResourceLimits = { ...LIMITS, memorySource: 'host' };
  const h = harness(tree(100), { limits: async () => limits });
  await h.guard.check();
  await h.guard.check();
  assert.equal(h.limitEvents.length, 1);
  assert.deepEqual(h.limitEvents[0]?.payload, { action: 'limits', capMiB: 1000, limitMin: 40, memorySource: 'host' });
  limits = { ...LIMITS, memoryCapBytes: 1500 * MIB, memorySource: 'cgroup' };
  await h.guard.check();
  assert.equal(h.limitEvents.length, 2);
});

// ---- real processes -----------------------------------------------------------------------------------

/**
 * A fake `claude`: a shell that runs `command` as its child and prints its exit status. Output goes to a file, as
 * Claude Code's Bash tool does (a socket, like Node's 'pipe', cannot be reopened through /proc).
 */
function fakeCoordinator(t: TestContext, command: string): { pid: number; output: Promise<string> } {
  const file = join(mkdtempSync(join(tmpdir(), 'bullpen-guard-')), 'task.output');
  const fd = openSync(file, 'a');
  const child = spawn('sh', ['-c', `${command} & wait $!; echo "exit=$?"`], { stdio: ['ignore', fd, fd], detached: true });
  closeSync(fd);
  const output = new Promise<string>((resolve) => child.on('close', () => resolve(readFileSync(file, 'utf8'))));
  if (child.pid === undefined) throw new Error('spawn failed');
  const groupPid = child.pid;
  // Whatever the test ends with (a failed assert included), nothing it started stays running.
  t.after(() => killProcessGroup(groupPid));
  return { pid: groupPid, output };
}

function killProcessGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

function realGuard(rootPid: number, limits: ResourceLimits, events: NewEvent[], minMemoryStopBytes?: number): ResourceGuard {
  const exec = createCoordExec(undefined);
  return new ResourceGuard({
    proc: realProcSource,
    limits: async () => limits,
    roots: () => [{ ...ROOT, pid: rootPid }],
    coordUids: [],
    selfPid: process.pid,
    notify: async (pid, _uid, message) => {
      const result = await exec(notifyCommand(pid, message), '/');
      if (result.code !== 0) throw new Error(result.stderr);
    },
    record: (event) => {
      if (event.payload['action'] !== 'limits') events.push(event);
    },
    killGraceMs: 500,
    ...(minMemoryStopBytes === undefined ? {} : { minMemoryStopBytes }),
  });
}


test('real process: a command past the time limit is stopped, the coordinator reads why and carries on', { skip: NEEDS_LINUX_PROC }, async (t) => {
  // A shell, like every Bash tool call (`; true` keeps sh from exec-ing sleep in place).
  const coordinator = fakeCoordinator(t, `sh -c 'sleep 30; true'`);
  const events: NewEvent[] = [];
  const guard = realGuard(coordinator.pid, { memoryCapBytes: 64 * 1024 * MIB, commandMaxMs: 200 }, events);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const started = Date.now();
  await guard.check();
  // Never hang the suite if the guard failed to stop it.
  if (events.length === 0) killProcessGroup(coordinator.pid);
  const output = await coordinator.output;
  await guard.settled();
  assert.ok(Date.now() - started < 10_000);
  assert.match(output, /\[bullpen\] Bullpen stopped this command/);
  assert.match(output, /exit=143/);
  assert.equal(events[0]?.payload['reason'], 'time');
  assert.match(String(events[0]?.payload['command']), /sh -c sleep 30; true/);
});

test('real process: a command over the memory cap is stopped and recorded; the event loop stays responsive', { skip: NEEDS_LINUX_PROC }, async (t) => {
  // Holds about 64 MiB of filled buffer (pages really used) until stopped: kept small, since this runs inside Bullpen's
  // own test suite, which a coordinator runs under the real cap; the stop minimum is lowered to match.
  const hog = `${JSON.stringify(process.execPath)} -e "globalThis.b = Buffer.alloc(64 * 1024 * 1024, 1); setInterval(() => {}, 1000)"`;
  const coordinator = fakeCoordinator(t, hog);
  const events: NewEvent[] = [];
  const guard = realGuard(coordinator.pid, { memoryCapBytes: 64 * MIB, commandMaxMs: 10 * MINUTE }, events, 32 * MIB);
  const rssOf = async (): Promise<number> => (await realProcSource.list()).filter((entry) => entry.ppid === coordinator.pid).reduce((sum, entry) => sum + entry.rssBytes, 0);
  const deadline = Date.now() + 10_000;
  while ((await rssOf()) <= 80 * MIB && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  let ticks = 0;
  const ticker = setInterval(() => {
    ticks += 1;
  }, 10);
  await guard.check();
  // Never hang the suite if the guard failed to stop it.
  if (events.length === 0) killProcessGroup(coordinator.pid);
  const output = await coordinator.output;
  await guard.settled();
  clearInterval(ticker);
  assert.ok(ticks > 0);
  assert.match(output, /\[bullpen\] Bullpen stopped this command \(SIGTERM, then SIGKILL\): it used \d+ MiB/);
  assert.match(output, /exit=143/);
  assert.equal(events[0]?.kind, 'resource_limit');
  assert.equal(events[0]?.payload['reason'], 'memory');
});

test('a lasting failure is one error event, not one per pass', async () => {
  const h = harness([]);
  h.fake.list = async () => {
    throw new Error('proc worker stuck 3 times');
  };
  await h.guard.check(); // a failing /proc read is an error event, never a throw
  await h.guard.check();
  assert.equal(h.events[0]?.kind, 'error');
  assert.equal(h.events.filter((event) => event.kind === 'error').length, 1);
});

test('the worker /proc source: calls that block time out; one stalled worker is one strike; stalls of cmdline never touch the poll', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-procworker-'));
  const script = join(dir, 'stuck-worker.mjs');
  // Answers list at once, never anything else: like a cmdline read blocked on a process's mmap lock.
  writeFileSync(script, "import { parentPort } from 'node:worker_threads'; parentPort.on('message', (m) => { if (m.op === 'list') parentPort.postMessage({ id: m.id, ok: true, result: [] }); });\n");
  const source = createWorkerProcSource(pathToFileURL(script));
  const started = Date.now();
  // Several calls stalled on the same worker together: abandoned once, so the next calls still get a fresh worker.
  const together = await Promise.allSettled([source.setOomScoreAdj(1, 1, 1000), source.setOomScoreAdj(2, 2, 1000), source.setOomScoreAdj(3, 3, 1000), source.cmdline(4)]);
  assert.ok(together.every((result) => result.status === 'rejected'));
  await assert.rejects(source.cmdline(5), /timed out/);
  // The poll has its own worker: unaffected by the stalled aux calls.
  assert.deepEqual(await source.list(), []);
  assert.ok(Date.now() - started < 10_000);
});

test('the real worker /proc source lists this process and reads its cmdline', { skip: NEEDS_LINUX_PROC }, async () => {
  const entries = await realProcSource.list();
  const self = entries.find((entry) => entry.pid === process.pid);
  assert.ok(self);
  assert.ok(self.rssBytes > 0);
  assert.match(await realProcSource.cmdline(process.pid), /node/);
});

// ---- BULLPEN-73: the self-check's requests ------------------------------------------------------------------------

function withCpu(entries: ProcEntry[], cpu: Record<number, [number, number]>): ProcEntry[] {
  return entries.map((entry) => {
    const ticks = cpu[entry.pid];
    return ticks === undefined ? entry : { ...entry, cpuTicks: ticks[0], childCpuTicks: ticks[1] };
  });
}

test('runProgress sums each run\'s command CPU (and what claude reaped), never claude\'s own', async () => {
  const h = harness(withCpu(tree(400), { 100: [9_999, 40], 200: [1, 2], 201: [300, 0], 202: [5, 0], 300: [7, 0], 301: [10, 0] }));
  const progress = await h.guard.runProgress();
  assert.deepEqual(progress.get('run-1'), { commands: 2, cpuTicks: 40 + 1 + 2 + 300 + 5 + 7 + 10, rssBytes: (250 + 3 + 400 + 50 + 3 + 20) * MIB });
});

test('stopLargestCommand stops the coordinator command using the most memory, with the self-check\'s reason', async () => {
  const h = harness(tree(400));
  const stopped = await h.guard.stopLargestCommand('the container stayed at 97%');
  assert.deepEqual(stopped, { runId: 'run-1', pid: 200, rssMiB: 453 });
  assert.deepEqual(h.fake.signals.filter(([, signal]) => signal === 'SIGTERM').map(([pid]) => pid).sort(), [200, 201, 202]);
  assert.match(h.notes[0]?.message ?? '', /^\[bullpen\] Bullpen stopped this command \(SIGTERM, then SIGKILL\): the container stayed at 97%\./);
  assert.equal(h.events[0]?.payload['reason'], 'healing');
  assert.equal(h.events[0]?.payload['why'], 'the container stayed at 97%');
  assert.ok(!h.fake.signals.some(([pid]) => pid === 100), 'never claude');
  await h.guard.settled();
});

test('stopRunCommands stops every command of one run only; leftoverProcesses lists old orphans only', async () => {
  const other: GuardRoot = { ...ROOT, pid: 500, runId: 'run-2' };
  const entries = [...tree(400), proc(500, SELF_PID, 250, 50, COORD_UID, 5000, 'claude'), proc(600, 500, 30, 3), proc(400, 1, 10, 30), proc(410, 1, 10, 2)];
  const h = harness(entries, { roots: () => [ROOT, other] });
  assert.equal(await h.guard.stopRunCommands('run-2', 'quiet for 31 min'), 1);
  assert.deepEqual(h.fake.signals.map(([pid]) => pid), [600]);
  assert.deepEqual((await h.guard.leftoverProcesses(10 * MINUTE)).map((leftover) => leftover.pid), [400]);
  assert.equal(await h.guard.stopLeftovers(10 * MINUTE, 'left over'), 1);
  assert.ok(h.fake.signals.some(([pid, signal]) => pid === 400 && signal === 'SIGTERM'));
  assert.ok(!h.fake.signals.some(([pid]) => pid === 410), 'a young process is not a leftover');
  await h.guard.settled();
});
