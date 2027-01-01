import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { mkdtempSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { linuxOnly } from '../linux-only.js';
import { endRelease, insertRelease } from '../release/store.js';
import { readTreeCpuMs } from '../coordinator/resource-guard.js';
import { runTimed } from '../release/timed-command.js';
import { openDatabase } from '../store/db.js';
import { processCpu } from './process-cpu.js';
import { loopTrace, releaseTraces } from './release-trace.js';
import { createTracer, LOOP_TRACE, spansOf } from './spans.js';
import type { Span } from './spans.js';

const T0 = Date.parse('2027-01-01T08:00:00.000Z');
const MINUTE_MS = 60_000;
const at = (minute: number): number => T0 + minute * MINUTE_MS;
const iso = (minute: number): string => new Date(at(minute)).toISOString();

function release(db: DatabaseSync, id: string, startMinute: number, endMinute: number, state: 'succeeded' | 'failed' = 'succeeded'): void {
  insertRelease(db, { id, startedAt: iso(startMinute), head: id.repeat(40).slice(0, 40), tickets: ['BULLPEN-1', 'BULLPEN-2'], anchor: 'BULLPEN-1', closable: [], untrusted: [] });
  endRelease(db, id, { state, reason: '', at: iso(endMinute) });
}

function stage(db: DatabaseSync, minute: number, payload: Record<string, unknown>): void {
  db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'bullpen', 'deploy', ?)").run(iso(minute), JSON.stringify(payload));
}

function timedSteps(db: DatabaseSync, trace: string, steps: ReadonlyArray<[string, number, number, number | undefined]>): void {
  const timer = createTracer(db, () => at(100), assert.ifError)(trace);
  for (const [step, from, to, cpuMinutes] of steps) timer.record({ step, startMs: at(from), endMs: at(to), cpuMs: cpuMinutes === undefined ? undefined : cpuMinutes * MINUTE_MS });
}

type Shown = [string, string, number, number];

function shown(db: DatabaseSync): Shown[] {
  return (releaseTraces(db)[0]?.steps ?? []).map(({ label, kind, startMs, endMs }) => [label, kind, (startMs - T0) / MINUTE_MS, (endMs - T0) / MINUTE_MS]);
}

function liveAfterWaits(): DatabaseSync {
  const db = openDatabase(':memory:');
  release(db, 'a', -60, -30);
  stage(db, -20, { stage: 'release_gate', gate: 'already_live' });
  stage(db, -10, { stage: 'release_waiting' });
  release(db, 'b', 0, 50);
  stage(db, 45, { stage: 'release_submitted', release: 'b' });
  return db;
}

test('BULLPEN-562: a timed release draws waiting and computing apart, from the first wait to live', () => {
  const db = liveAfterWaits();
  timedSteps(db, 'b', [['install', 0, 1, 0.2], ['review', 1, 5, undefined], ['review', 2, 9, undefined], ['tests', 1, 8, 12], ['swap_wait', 9, 29, undefined]]);
  stage(db, 12, { stage: 'release_waiting' });
  assert.deepEqual(shown(db), [
    ['Waiting for running agents to finish', 'waiting', -10, 0],
    ['Installing its packages', 'waiting', 0, 1],
    ['The AI reviewer reading the change', 'waiting', 1, 9],
    ['Running the whole test suite', 'computing', 1, 8],
    ['Waiting for running agents to finish', 'waiting', 9, 29],
    ['Keg building and testing the new version', 'waiting', 29, 45],
    ['The rest of the way to live: approval if asked, starting, health watch, closing tickets', 'waiting', 45, 50],
  ]);
  const [trace] = releaseTraces(db);
  assert.deepEqual(trace?.totals, { waiting: 53 * MINUTE_MS, computing: 7 * MINUTE_MS, unmeasured: 0 }, 'overlapping steps count once');
  assert.equal(trace?.profile, 'no');
  assert.match(trace?.evidence ?? '', /20 min, 33% of the release.*is waiting.*"Running the whole test suite": 12 min of processor time in 7 min/);
});

test('BULLPEN-562: a profile is advised only when the largest step is busy computing', () => {
  const cases: Array<[string, Array<[string, number, number, number | undefined]>, string]> = [
    ['busy tests are the largest step', [['tests', 0, 40, 60], ['swap_wait', 40, 41, undefined]], 'yes'],
    ['slow tests that barely use the processor', [['tests', 0, 40, 4], ['swap_wait', 40, 41, undefined]], 'no'],
    ['tests whose processor time could not be read', [['tests', 0, 40, undefined], ['swap_wait', 40, 41, undefined]], 'unknown'],
    ['a release from before the steps were timed', [], 'unknown'],
  ];
  for (const [name, steps, expected] of cases) {
    const db = liveAfterWaits();
    timedSteps(db, 'b', steps);
    assert.equal(releaseTraces(db)[0]?.profile, expected, name);
  }
});

test('BULLPEN-562: earlier tries and the waits around them are part of the next live release', () => {
  const db = openDatabase(':memory:');
  release(db, 'a', -90, -80);
  stage(db, -70, { stage: 'release_pacer_denied' });
  release(db, 'c', -60, -50, 'failed');
  stage(db, -55, { stage: 'release_waiting' });
  stage(db, -40, { stage: 'release_gate', gate: 'retry_window' });
  release(db, 'b', 0, 50);
  assert.deepEqual(shown(db), [
    ['Waiting for Claude usage to free up', 'waiting', -70, -60],
    ['An earlier try that did not ship', 'unmeasured', -60, -50],
    ['Waiting for the next try', 'waiting', -40, 0],
    ['Tests, review, agents finishing and Keg\'s build (not timed apart)', 'unmeasured', 0, 50],
  ]);
  assert.match(releaseTraces(liveAfterWaits())[0]?.evidence ?? '', /not timed step by step/);
  const mostlyWaiting = liveAfterWaits();
  stage(mostlyWaiting, -29, { stage: 'release_pacer_denied' });
  mostlyWaiting.exec("DELETE FROM events WHERE ts = '" + iso(45) + "'");
  mostlyWaiting.exec("UPDATE self_releases SET ended_at = '" + iso(8) + "' WHERE id = 'b'");
  assert.match(releaseTraces(mostlyWaiting)[0]?.evidence ?? '', /is waiting.*Computing can only hide in the 8 min that was not timed/, 'an untimed stretch is never called idle');
  assert.deepEqual(releaseTraces(openDatabase(':memory:')), []);
});

test('BULLPEN-562: the scheduling summary covers the last day and ranks its steps', () => {
  const db = openDatabase(':memory:');
  assert.equal(loopTrace(db, new Date(at(0))), undefined);
  timedSteps(db, LOOP_TRACE, [['collect', -2000, -1990, 9], ['start', -100, -99, 0.1], ['collect', -90, -88, 0.1], ['collect', -60, -56, 0.1]]);
  const loop = loopTrace(db, new Date(at(0)));
  assert.deepEqual(loop?.steps.map(({ label, runs, totalMs, longestMs }) => [label, runs, totalMs / MINUTE_MS, longestMs / MINUTE_MS]), [['Reading tickets, services and checks', 2, 6, 4], ['Starting agents', 1, 1, 1]]);
  assert.deepEqual([loop?.windowMs, loop?.busyMs, loop?.profile], [100 * MINUTE_MS, 7 * MINUTE_MS, 'no']);
});

test('BULLPEN-562: timing a step never changes its outcome, and old spans are dropped', async () => {
  const db = openDatabase(':memory:');
  const errors: unknown[] = [];
  let nowMs = T0;
  const timer = createTracer(db, () => nowMs, (error) => errors.push(error))('b');
  await assert.rejects(timer.time('tests', async () => { nowMs += 5; throw new Error('tests broke'); }), /tests broke/);
  const failed: Span[] = [{ step: 'tests', startMs: T0, endMs: T0 + 5, cpuMs: undefined }];
  assert.deepEqual(spansOf(db, 'b'), failed, 'a step that fails is still timed');
  nowMs += 15 * 24 * 60 * MINUTE_MS;
  await timer.time('install', async () => undefined);
  assert.deepEqual(spansOf(db, 'b').map(({ step }) => step), ['install']);
  db.exec('DROP TABLE trace_spans');
  assert.equal(await timer.time('copy', async () => 'copied'), 'copied', 'a trace that cannot be written does not stop the release');
  assert.equal(errors.length, 1);
});

test('BULLPEN-562: processor time covers a command\'s children, also in their own process group', linuxOnly('reads processor time from /proc'), async () => {
  const busy = "const end = Date.now() + 60000; while (Date.now() < end);";
  const parent = `const busy = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(busy)}], { detached: true, stdio: 'ignore' }); process.stdin.resume().on('end', () => { busy.kill('SIGKILL'); process.exit(); });`;
  const child = spawn(process.execPath, ['-e', parent], { stdio: ['pipe', 'ignore', 'ignore'] });
  const pid = child.pid ?? 0;
  let latest = 0;
  const cpu = processCpu(20, async (root) => {
    const spent = await readTreeCpuMs(root);
    latest = spent ?? latest;
    return spent;
  });
  cpu.watch(pid);
  try {
    const deadline = Date.now() + 30000;
    while (latest < 400 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok((cpu.spentMs() ?? 0) >= 400, 'the detached busy child is counted');
  } finally {
    child.stdin.end();
    await once(child, 'exit');
  }
  assert.equal(await readTreeCpuMs(pid), undefined, 'a process that is gone has no reading');
});

test('BULLPEN-562, BULLPEN-860: a timed release command gets its processor reading without a /proc read on the main thread', linuxOnly('reads processor time from /proc'), async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-trace-'));
  const finish = join(dir, 'finish');
  const mainThreadReads: unknown[] = [];
  for (const name of ['readdirSync', 'readFileSync'] as const) {
    const original = fs[name] as (...args: unknown[]) => unknown;
    t.mock.method(fs, name, (...args: unknown[]) => {
      if (String(args[0]).startsWith('/proc')) mainThreadReads.push(args[0]);
      return original(...args);
    });
  }
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(dir, { recursive: true });
  });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const db = openDatabase(':memory:');
  const steps = createTracer(db, Date.now, assert.ifError)('a');
  const command = { args: ['sh', '-c', 'while [ ! -e "$0" ]; do sleep 0.05; done', finish], cwd: '/', env: { PATH: process.env['PATH'] ?? '' }, timeoutMs: MINUTE_MS };
  const running = runTimed(steps, 'install', command, undefined, new AbortController().signal);
  t.mock.timers.tick(MINUTE_MS);
  await readTreeCpuMs(process.pid);
  fs.writeFileSync(finish, '');
  const { code } = await running;
  const [span] = spansOf(db, 'a');
  assert.deepEqual([code, span?.step, typeof span?.cpuMs], [0, 'install', 'number']);
  assert.deepEqual(mainThreadReads, []);
});

test('BULLPEN-860: a stalled processor read is not repeated, and one that fails leaves the step unmeasured', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const replies: Array<{ resolve: (spentMs: number) => void; reject: (error: Error) => void }> = [];
  const cpu = processCpu(1, () => new Promise((resolve, reject) => replies.push({ resolve, reject })));
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  cpu.watch(1);
  t.mock.timers.tick(5);
  assert.equal(replies.length, 1, 'no second read while the first is stalled');
  replies[0]?.resolve(700);
  await settle();
  t.mock.timers.tick(1);
  assert.equal(replies.length, 2, 'sampling goes on after the stall');
  replies[1]?.reject(new Error('trace /proc worker: treeCpu timed out'));
  await settle();
  t.mock.timers.tick(5);
  assert.equal(replies.length, 2, 'sampling stops after a failed read');
  assert.equal(cpu.spentMs(), undefined, 'a failed read is not shown as a low reading');
});
