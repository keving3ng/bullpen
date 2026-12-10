import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SerialQueue, TimeoutError, abortAfter, sleep, withTimeout, withTimeoutFallback } from './async.js';

const SHORT_MS = 20;
const LONG_MS = 5_000;

test('BULLPEN-112: withTimeout passes the result through, or rejects with a TimeoutError naming the work', async () => {
  assert.equal(await withTimeout(Promise.resolve('ok'), LONG_MS, 'work'), 'ok');
  await assert.rejects(withTimeout(sleep(LONG_MS), SHORT_MS, 'the probe'), (error: unknown) => error instanceof TimeoutError && error.message === `the probe took longer than ${SHORT_MS} ms`);
  await assert.rejects(withTimeout(Promise.reject(new Error('boom')), LONG_MS, 'work'), /boom/);
});

test('BULLPEN-112: withTimeoutFallback resolves with the fallback once the deadline passes', async () => {
  assert.equal(await withTimeoutFallback(Promise.resolve('done'), LONG_MS, 'late'), 'done');
  assert.equal(await withTimeoutFallback(sleep(LONG_MS).then(() => 'slow'), SHORT_MS, 'late'), 'late');
});

test('BULLPEN-112: abortAfter aborts at the deadline and cancel prevents it', async () => {
  const fired = abortAfter(SHORT_MS);
  await sleep(SHORT_MS * 3);
  assert.equal(fired.abort.signal.aborted, true);
  const cancelled = abortAfter(SHORT_MS);
  cancelled.cancel();
  await sleep(SHORT_MS * 3);
  assert.equal(cancelled.abort.signal.aborted, false);
});

test('BULLPEN-112: SerialQueue runs tasks in order, hands a failure to its caller only, and keeps going', async () => {
  const queue = new SerialQueue();
  const order: string[] = [];
  const first = queue.run(async () => {
    await sleep(SHORT_MS);
    order.push('first');
    return 1;
  });
  const failing = queue.run(async () => {
    order.push('failing');
    throw new Error('task failed');
  });
  const third = queue.run(async () => {
    order.push('third');
    return 3;
  });
  assert.equal(await first, 1);
  await assert.rejects(failing, /task failed/);
  assert.equal(await third, 3);
  assert.deepEqual(order, ['first', 'failing', 'third']);
});
