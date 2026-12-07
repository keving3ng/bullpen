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
  assert.equal(signals[0]?.aborted, true);
  assert.equal(signals.length, 1, 'the fresh run waits for the old one to end: never two at once');
  loop.restart();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(signals.length, 2, 'one fresh run, however often restart is asked for');
  assert.equal(signals[0]?.aborted, true);
  assert.equal(signals[1]?.aborted, false);
  app.abort();
  await loop.settled();
  assert.equal(signals[1]?.aborted, true);
  loop.start();
  assert.equal(signals.length, 2, 'nothing starts after shutdown');
});

test('RestartableLoop: a run that ignores the abort is never doubled', async () => {
  const app = new AbortController();
  let started = 0;
  const loop = new RestartableLoop(() => {
    started += 1;
    return new Promise<void>(() => undefined);
  }, app.signal);
  loop.start();
  loop.restart();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(started, 1);
});
