import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KeyedLock } from './keyed-lock.js';

const STEP_MS = 20;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Tracker {
  inFlight: number;
  maxInFlight: number;
}

async function tracked(tracker: Tracker): Promise<void> {
  tracker.inFlight += 1;
  tracker.maxInFlight = Math.max(tracker.maxInFlight, tracker.inFlight);
  await sleep(STEP_MS);
  tracker.inFlight -= 1;
}

test('operations on one key are serialised', async () => {
  const lock = new KeyedLock();
  const tracker: Tracker = { inFlight: 0, maxInFlight: 0 };
  await Promise.all([lock.run('/repos/a', () => tracked(tracker)), lock.run('/repos/a', () => tracked(tracker)), lock.run('/repos/a', () => tracked(tracker))]);
  assert.equal(tracker.maxInFlight, 1);
});

test('different keys run concurrently', async () => {
  const lock = new KeyedLock();
  const tracker: Tracker = { inFlight: 0, maxInFlight: 0 };
  await Promise.all([lock.run('/repos/a', () => tracked(tracker)), lock.run('/repos/b', () => tracked(tracker))]);
  assert.equal(tracker.maxInFlight, 2);
});

test('a failing operation releases the lock and rejects its caller', async () => {
  const lock = new KeyedLock();
  const failing = lock.run('/repos/a', async () => {
    throw new Error('boom');
  });
  const next = lock.run('/repos/a', async () => 'ran');
  await assert.rejects(failing, /boom/);
  assert.equal(await next, 'ran');
});
