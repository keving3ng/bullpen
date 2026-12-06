import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTypingIndicator, TYPING_MAX_MS, TYPING_REFRESH_MS } from './typing-indicator.js';

const REFRESH = 20;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function harness(sendImpl?: (signal: AbortSignal) => Promise<void>, extra: { maxMs?: number } = {}) {
  const sends: AbortSignal[] = [];
  const errors: string[] = [];
  const typing = createTypingIndicator({
    sendTyping: async (signal) => {
      sends.push(signal);
      if (sendImpl) await sendImpl(signal);
    },
    onError: (message) => errors.push(message),
    refreshMs: REFRESH,
    ...extra,
  });
  return { typing, sends, errors };
}

test('defaults: refresh about every 4 s, capped past Leon\'s 10-minute turn timeout', () => {
  assert.equal(TYPING_REFRESH_MS, 4_000);
  assert.ok(TYPING_MAX_MS > 10 * 60_000);
});

test('sends typing at once, before the work even starts', async () => {
  const h = harness();
  let sendsWhenWorkStarted = -1;
  await h.typing(async () => { sendsWhenWorkStarted = h.sends.length; });
  assert.equal(sendsWhenWorkStarted, 1);
});

test('refreshes while the work runs, then stops when it settles (no leaked timer)', async () => {
  const h = harness();
  const result = await h.typing(async () => { await sleep(REFRESH * 5.5); return 'reply'; });
  assert.equal(result, 'reply');
  const sent = h.sends.length;
  assert.ok(sent >= 4, `expected at least 4 sends, got ${sent}`);
  await sleep(REFRESH * 4);
  assert.equal(h.sends.length, sent, 'no refresh after the reply');
  assert.ok(h.sends.every((signal) => signal.aborted), 'stop aborts the request signal');
  assert.deepEqual(h.errors, []);
});

test('stops when the work throws, and rethrows the same error', async () => {
  const h = harness();
  const boom = new Error('turn failed');
  await assert.rejects(h.typing(async () => { await sleep(REFRESH * 2.5); throw boom; }), (e) => e === boom);
  const sent = h.sends.length;
  await sleep(REFRESH * 4);
  assert.equal(h.sends.length, sent);
});

test('stops at the hard cap even if the work never settles (timeout path)', async () => {
  const h = harness(undefined, { maxMs: REFRESH * 3.5 });
  let finish: (() => void) | undefined;
  const pending = h.typing(() => new Promise<void>((resolve) => { finish = resolve; }));
  await sleep(REFRESH * 8);
  const sent = h.sends.length;
  assert.ok(sent >= 2 && sent <= 4, `sends ${sent}`);
  await sleep(REFRESH * 4);
  assert.equal(h.sends.length, sent, 'no refresh after the cap');
  finish?.();
  await pending;
});

test('a failing sendChatAction is logged once and never fails or delays the work', async () => {
  const h = harness(async () => { const e = new Error('nope'); e.name = 'TelegramApiError'; e.message = 'sendChatAction failed: HTTP 502'; throw e; });
  const result = await h.typing(async () => { await sleep(REFRESH * 3.5); return 42; });
  assert.equal(result, 42);
  assert.ok(h.sends.length >= 3);
  assert.deepEqual(h.errors, ['sendChatAction failed: HTTP 502']);
});

test('a synchronous throw or a network error logs the error name only', async () => {
  const sync = createTypingIndicator({
    sendTyping: () => { throw new TypeError('https://api.telegram.org/botSECRET/sendChatAction'); },
    onError: (message) => errors.push(message),
    refreshMs: REFRESH,
  });
  const errors: string[] = [];
  assert.equal(await sync(async () => 'ok'), 'ok');
  assert.deepEqual(errors, ['sendChatAction failed: TypeError']);
});

test('a hung sendChatAction never delays the reply, is not re-sent while pending, and is aborted on stop', async () => {
  const h = harness((signal) => new Promise<void>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  }));
  const started = Date.now();
  const result = await h.typing(async () => { await sleep(REFRESH * 3.5); return 'done'; });
  assert.equal(result, 'done');
  assert.ok(Date.now() - started < REFRESH * 20);
  assert.equal(h.sends.length, 1, 'no pile-up of pending requests');
  await sleep(5);
  assert.ok(h.sends[0]?.aborted);
  assert.deepEqual(h.errors, [], 'the abort at stop is not a failure');
});

test('an onError that throws does not break the work', async () => {
  const typing = createTypingIndicator({
    sendTyping: async () => { throw new Error('x'); },
    onError: () => { throw new Error('log down'); },
    refreshMs: REFRESH,
  });
  assert.equal(await typing(async () => { await sleep(5); return 'fine'; }), 'fine');
});
