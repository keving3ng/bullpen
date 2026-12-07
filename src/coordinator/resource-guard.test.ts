import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NewEvent } from '../store/events.js';
import { createCoordExec } from './coord-exec.js';
import {
  BULLPEN_HEADROOM_BYTES, breachMessage, containerMemoryLimitBytes, MESSAGE_PREFIX, MIN_MEMORY_CAP_BYTES, memoryCapBytes, notifyCommand,
  parseProcEntry, realProcSource, ResourceGuard,
} from './resource-guard.js';
import type { GuardRoot, ProcEntry, ProcSource, ResourceGuardDeps, ResourceLimits } from './resource-guard.js';

const MIB = 1024 * 1024;
const MINUTE = 60_000;
const SELF_PID = 7;
const COORD_UID = 1001;
const LIMITS: ResourceLimits = { memoryCapBytes: 1000 * MIB, commandMaxMs: 40 * MINUTE };
const ROOT: GuardRoot = { pid: 100, runId: 'run-1', project: 'vivi', ticket: 'VIVI-82', agent: 'coord-vivi', directive: 0 };

function proc(pid: number, ppid: number, rssMiB: number, ageMin = 1, uid = COORD_UID, startTicks = pid * 10): ProcEntry {
  return { pid, ppid, uid, rssBytes: rssMiB * MIB, startTicks, ageMs: ageMin * MINUTE };
}

class FakeProc implements ProcSource {
  signals: Array<[number, string]> = [];
  oom: Array<[number, number]> = [];
  constructor(public entries: ProcEntry[]) {}
  list(): ProcEntry[] {
    return this.entries;
  }
  cmdline(pid: number): string {
    return pid === 201 ? 'vitest run --root / /tmp/vivi82-db/dump.test.ts' : `cmd-${pid}`;
  }
  signal(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
    this.signals.push([pid, signal]);
  }
  setOomScoreAdj(pid: number, value: number): void {
    this.oom.push([pid, value]);
  }
}

interface Harness {
  guard: ResourceGuard;
  fake: FakeProc;
  events: NewEvent[];
  notes: Array<{ pid: number; uid: number; message: string }>;
}

function harness(entries: ProcEntry[], overrides: Partial<ResourceGuardDeps> = {}): Harness {
  const fake = new FakeProc(entries);
  const events: NewEvent[] = [];
  const notes: Harness['notes'] = [];
  const guard = new ResourceGuard({
    proc: fake,
    limits: () => LIMITS,
    roots: () => [ROOT],
    coordUids: [COORD_UID],
    selfPid: SELF_PID,
    notify: async (pid, uid, message) => {
      notes.push({ pid, uid, message });
    },
    record: (event) => events.push(event),
    killGraceMs: 5,
    ...overrides,
  });
  return { guard, fake, events, notes };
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
  assert.match(h.notes[0]?.message ?? '', /ran 57 min, over Bullpen's limit of 40 min/);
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

test('orphaned coordinator processes count and are stopped; Bullpen\'s own coordinator-user commands are not limited', async () => {
  const entries = [
    ...tree(100),
    // A vitest left behind by an ended run (reparented to tini) and its worker.
    proc(400, 1, 900, 70),
    proc(401, 400, 100, 70),
    // Bullpen's own git clone as coord: child of Bullpen, old and big, never touched.
    proc(500, SELF_PID, 900, 70),
    // Another uid entirely.
    proc(600, 1, 900, 70, 0),
  ];
  const h = harness(entries, { roots: () => [] });
  await h.guard.check();
  assert.deepEqual(h.fake.signals.map(([pid]) => pid).sort(), [400, 401]);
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

test('each claude process gets oom_score_adj 1000 once', async () => {
  const h = harness(tree(100));
  await h.guard.check();
  await h.guard.check();
  assert.deepEqual(h.fake.oom, [[100, 1000]]);
});

test('a failing /proc read is an error event, never a throw', async () => {
  const h = harness([]);
  h.fake.list = () => {
    throw new Error('proc unreadable');
  };
  await h.guard.check();
  assert.equal(h.events[0]?.kind, 'error');
});

test('the cap is the container limit minus Bullpen\'s headroom, an explicit value, or the floor', () => {
  assert.equal(memoryCapBytes(undefined, 2048 * MIB), 2048 * MIB - BULLPEN_HEADROOM_BYTES);
  assert.equal(memoryCapBytes(1536, 2048 * MIB), 1536 * MIB);
  assert.equal(memoryCapBytes(undefined, 600 * MIB), MIN_MEMORY_CAP_BYTES);
  assert.equal(containerMemoryLimitBytes(() => '2147483648\n', 8 * 1024 * MIB), 2048 * MIB);
  assert.equal(containerMemoryLimitBytes(() => 'max\n', 8 * 1024 * MIB), 8 * 1024 * MIB);
  assert.equal(containerMemoryLimitBytes(() => {
    throw new Error('ENOENT');
  }, 4096 * MIB), 4096 * MIB);
});

test('parseProcEntry reads ppid, uid, VmRSS and start time (a comm with spaces and parens included)', () => {
  const status = 'Name:\tvitest\nPPid:\t200\nUid:\t1001\t1001\t1001\t1001\nVmRSS:\t  1740800 kB\n';
  const fields = ['S', '200', ...Array.from({ length: 17 }, () => '0'), '12345', '0', '0'];
  const stat = `201 (node (vitest) x) ${fields.join(' ')}`;
  assert.deepEqual(parseProcEntry(201, status, stat, 200), { pid: 201, ppid: 200, uid: 1001, rssBytes: 1740800 * 1024, startTicks: 12345, ageMs: 76_550 });
  assert.equal(parseProcEntry(2, 'Name:\tkthreadd\nPPid:\t0\nUid:\t0\t0\t0\t0\n', stat, 200)?.rssBytes, 0);
});

test('breachMessage explains the time limit in minutes', () => {
  assert.match(breachMessage('time', { commandRssBytes: 0, totalRssBytes: 0, limits: LIMITS, ageMs: 41 * MINUTE }), /ran 41 min/);
});

// ---- real processes -----------------------------------------------------------------------------------

/**
 * A fake `claude`: a shell that runs `command` as its child and prints its exit status. Output goes to a file, as
 * Claude Code's Bash tool does (a socket, like Node's 'pipe', cannot be reopened through /proc).
 */
function fakeCoordinator(command: string): { pid: number; output: Promise<string> } {
  const file = join(mkdtempSync(join(tmpdir(), 'bullpen-guard-')), 'task.output');
  const fd = openSync(file, 'a');
  const child = spawn('sh', ['-c', `${command} & wait $!; echo "exit=$?"`], { stdio: ['ignore', fd, fd] });
  closeSync(fd);
  const output = new Promise<string>((resolve) => child.on('close', () => resolve(readFileSync(file, 'utf8'))));
  if (child.pid === undefined) throw new Error('spawn failed');
  return { pid: child.pid, output };
}

function realGuard(rootPid: number, limits: ResourceLimits, events: NewEvent[]): ResourceGuard {
  const exec = createCoordExec(undefined);
  return new ResourceGuard({
    proc: realProcSource,
    limits: () => limits,
    roots: () => [{ ...ROOT, pid: rootPid }],
    coordUids: [],
    selfPid: process.pid,
    notify: async (pid, _uid, message) => {
      const result = await exec(notifyCommand(pid, message), '/');
      if (result.code !== 0) throw new Error(result.stderr);
    },
    record: (event) => events.push(event),
    killGraceMs: 500,
  });
}

async function waitFor(predicate: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
}

test('real process: a command past the time limit is stopped, the coordinator reads why and carries on', async () => {
  const coordinator = fakeCoordinator('sleep 30');
  const events: NewEvent[] = [];
  const guard = realGuard(coordinator.pid, { memoryCapBytes: 64 * 1024 * MIB, commandMaxMs: 200 }, events);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const started = Date.now();
  await guard.check();
  const output = await coordinator.output;
  await guard.settled();
  assert.ok(Date.now() - started < 10_000);
  assert.match(output, /\[bullpen\] Bullpen stopped this command/);
  assert.match(output, /exit=143/);
  assert.equal(events[0]?.payload['reason'], 'time');
  assert.match(String(events[0]?.payload['command']), /sleep 30/);
});

test('real process: a command over the memory cap is stopped and recorded; the event loop stays responsive', async () => {
  // Holds about 200 MiB resident (filled, so the pages are really used) until stopped.
  const hog = `${JSON.stringify(process.execPath)} -e "globalThis.b = Buffer.alloc(200 * 1024 * 1024, 1); setInterval(() => {}, 1000)"`;
  const coordinator = fakeCoordinator(hog);
  const events: NewEvent[] = [];
  const guard = realGuard(coordinator.pid, { memoryCapBytes: 150 * MIB, commandMaxMs: 10 * MINUTE }, events);
  const rssOf = (): number => realProcSource.list().filter((entry) => entry.ppid === coordinator.pid).reduce((sum, entry) => sum + entry.rssBytes, 0);
  await waitFor(() => rssOf() > 180 * MIB, 10_000);
  let ticks = 0;
  const ticker = setInterval(() => {
    ticks += 1;
  }, 10);
  await guard.check();
  const output = await coordinator.output;
  await guard.settled();
  clearInterval(ticker);
  assert.ok(ticks > 0);
  assert.match(output, /\[bullpen\] Bullpen stopped this command \(SIGTERM, then SIGKILL\): it used \d+ MiB/);
  assert.match(output, /exit=143/);
  assert.equal(events[0]?.kind, 'resource_limit');
  assert.equal(events[0]?.payload['reason'], 'memory');
});
