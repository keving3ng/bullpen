import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RestartableLoop } from '../app.js';

test('RestartableLoop: restart aborts the current run and starts a fresh one; the app signal stops them all', async () => {
  const app = new AbortController();
  const signals: AbortSignal[] = [];
  const loop = new RestartableLoop((signal) => {
    signals.push(signal);
    return new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
  }, app.signal);
  loop.start();
  loop.restart();
  assert.equal(signals.length, 2);
  assert.equal(signals[0]?.aborted, true);
  assert.equal(signals[1]?.aborted, false);
  app.abort();
  await loop.settled();
  assert.equal(signals[1]?.aborted, true);
  loop.start();
  assert.equal(signals.length, 2, 'nothing starts after shutdown');
});
