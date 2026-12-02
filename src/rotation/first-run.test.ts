import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { FIRST_ROTATION_DELAY_MS, scheduleFirstCanaryRotation } from './first-run.js';
import type { FirstRotationDeps } from './first-run.js';

interface Timers {
  pending: Array<{ callback: () => void; delayMs: number }>;
  schedule: NonNullable<FirstRotationDeps['schedule']>;
}

function fakeTimers(): Timers {
  const pending: Timers['pending'] = [];
  return { pending, schedule: (callback, delayMs) => { pending.push({ callback, delayMs }); } };
}

function recordCanaryRotated(db: ReturnType<typeof openDatabase>): void {
  db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES ('2026-12-02T08:30:00Z', 'rotation', 'rotation', ?)")
    .run(JSON.stringify({ secret: 'rotation-canary', stage: 'rotated', fromVersion: 1, version: 2 }));
}

function harness(writes: boolean) {
  const db = openDatabase(':memory:');
  const timers = fakeTimers();
  const runs: number[] = [];
  const abort = new AbortController();
  const deps = (runJob: () => Promise<unknown>): FirstRotationDeps => ({
    db, redactor: new Redactor(), writes, signal: abort.signal, runJob, schedule: timers.schedule,
  });
  return { db, timers, runs, abort, deps };
}

const errorStages = (db: ReturnType<typeof openDatabase>): unknown[] =>
  db.prepare("SELECT json_extract(payload, '$.stage') AS stage FROM events WHERE kind = 'error'").all().map((row) => row['stage']);

test('with writes on and no recorded canary rotation, the job runs once after a delay', async () => {
  const h = harness(true);
  const runJob = async (): Promise<void> => {
    h.runs.push(1);
    recordCanaryRotated(h.db);
  };
  assert.equal(scheduleFirstCanaryRotation(h.deps(runJob)), true);
  assert.equal(h.runs.length, 0, 'nothing runs synchronously: startup is not blocked');
  assert.equal(h.timers.pending.length, 1);
  assert.equal(h.timers.pending[0]?.delayMs, FIRST_ROTATION_DELAY_MS);
  h.timers.pending[0]?.callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.runs.length, 1);

  // The next start (or a second call) sees the recorded success and schedules nothing.
  assert.equal(scheduleFirstCanaryRotation(h.deps(runJob)), false);
  assert.equal(h.timers.pending.length, 1);
});

test('nothing is scheduled with writes off or after a recorded success', () => {
  const off = harness(false);
  assert.equal(scheduleFirstCanaryRotation(off.deps(async () => undefined)), false);
  assert.equal(off.timers.pending.length, 0);

  const done = harness(true);
  recordCanaryRotated(done.db);
  assert.equal(scheduleFirstCanaryRotation(done.deps(async () => undefined)), false);
  assert.equal(done.timers.pending.length, 0);
});

test('a failing job run is logged, never thrown', async () => {
  const h = harness(true);
  assert.equal(scheduleFirstCanaryRotation(h.deps(async () => { throw new Error('vault down'); })), true);
  h.timers.pending[0]?.callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(errorStages(h.db), ['first_rotation']);
});

test('after shutdown begins the delayed run is skipped', async () => {
  const h = harness(true);
  let ran = false;
  scheduleFirstCanaryRotation(h.deps(async () => { ran = true; }));
  h.abort.abort();
  h.timers.pending[0]?.callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ran, false);
});
