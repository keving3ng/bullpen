import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTelegram, splitMessage } from './telegram.js';
import type { NewEvent } from './store/events.js';

const TOKEN = '123456:SECRET-token';
const OWNER = 42;

interface Call { url: string; init: RequestInit | undefined }

type Responder = (call: Call, index: number) => Response | Error;

function makeFetch(responder: Responder): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call = { url: String(input), init };
    calls.push(call);
    const result = responder(call, calls.length - 1);
    if (result instanceof Error) throw result;
    return result;
  }) as typeof fetch;
  return { fetch: fakeFetch, calls };
}

function updatesResponse(result: unknown[]): Response {
  return new Response(JSON.stringify({ ok: true, result }));
}

function msg(updateId: number, fromId: number, text?: string, chatType = 'private'): unknown {
  return { update_id: updateId, message: { from: { id: fromId }, chat: { type: chatType }, ...(text === undefined ? {} : { text }) } };
}

function setup(responder: Responder, onMessage: (t: string) => Promise<void> = async () => {}) {
  const fake = makeFetch(responder);
  const events: NewEvent[] = [];
  const received: string[] = [];
  const telegram = createTelegram({
    token: TOKEN,
    ownerId: OWNER,
    fetch: fake.fetch,
    onMessage: async (t) => { received.push(t); await onMessage(t); },
    log: (e) => events.push(e),
    backoffMs: 1,
  });
  return { telegram, events, received, calls: fake.calls };
}

test('owner message calls onMessage', async () => {
  const t = setup(() => updatesResponse([msg(1, OWNER, 'hello')]));
  await t.telegram.pollOnce();
  assert.deepEqual(t.received, ['hello']);
  assert.match(t.calls[0]?.url ?? '', /getUpdates\?timeout=50&offset=0$/);
});

test('non-owner message dropped and logged telegram_rejected with sender id only', async () => {
  const t = setup(() => updatesResponse([msg(1, 99, 'hi')]));
  await t.telegram.pollOnce();
  assert.deepEqual(t.received, []);
  assert.equal(t.events.length, 1);
  assert.equal(t.events[0]?.kind, 'telegram_rejected');
  assert.deepEqual(t.events[0]?.payload, { senderId: 99 });
});

test('owner message from a group chat is rejected', async () => {
  const t = setup(() => updatesResponse([msg(1, OWNER, 'hi', 'group')]));
  await t.telegram.pollOnce();
  assert.deepEqual(t.received, []);
  assert.equal(t.events[0]?.kind, 'telegram_rejected');
});

test('non-text owner message is skipped without a call', async () => {
  const t = setup(() => updatesResponse([msg(1, OWNER)]));
  await t.telegram.pollOnce();
  assert.deepEqual(t.received, []);
  assert.deepEqual(t.events, []);
});

test('offset advances past every update incl. rejected', async () => {
  const t = setup((_c, i) => (i === 0 ? updatesResponse([msg(10, 99, 'x'), msg(11, OWNER, 'y'), msg(12, OWNER)]) : updatesResponse([])));
  await t.telegram.pollOnce();
  await t.telegram.pollOnce();
  assert.match(t.calls[1]?.url ?? '', /offset=13$/);
});

test('onMessage error is logged, polling continues, offset advances', async () => {
  const t = setup(
    (_c, i) => (i === 0 ? updatesResponse([msg(5, OWNER, 'a'), msg(6, OWNER, 'b')]) : updatesResponse([])),
    async (text) => { if (text === 'a') throw new Error('boom'); },
  );
  await t.telegram.pollOnce();
  assert.deepEqual(t.received, ['a', 'b']);
  assert.equal(t.events[0]?.kind, 'error');
  await t.telegram.pollOnce();
  assert.match(t.calls[1]?.url ?? '', /offset=7$/);
});

test('network error in pollOnce logs error and does not throw; token never logged', async () => {
  const t = setup(() => new Error(`connect failed to https://api.telegram.org/bot${TOKEN}/getUpdates`));
  await t.telegram.pollOnce();
  assert.equal(t.events.length, 1);
  assert.equal(t.events[0]?.kind, 'error');
  assert.ok(!JSON.stringify(t.events).includes('SECRET'));
  assert.ok(!JSON.stringify(t.events).includes('api.telegram.org'));
  assert.equal(t.telegram.lastPollOkAt(), undefined);
});

test('http error logs method and status only', async () => {
  const t = setup(() => new Response('nope', { status: 502 }));
  await t.telegram.pollOnce();
  assert.deepEqual(t.events[0]?.payload, { message: 'getUpdates failed: HTTP 502' });
  assert.ok(!JSON.stringify(t.events).includes('SECRET'));
});

test('successful poll sets lastPollOkAt', async () => {
  const t = setup(() => updatesResponse([]));
  assert.equal(t.telegram.lastPollOkAt(), undefined);
  await t.telegram.pollOnce();
  assert.equal(typeof t.telegram.lastPollOkAt(), 'number');
});

test('long text split into <=4096 chunks on line boundaries', async () => {
  const t = setup(() => new Response(JSON.stringify({ ok: true, result: {} })));
  const line = 'a'.repeat(3000);
  await t.telegram.send(`${line}\n${line}\n${line}`);
  assert.equal(t.calls.length, 3);
  for (const call of t.calls) {
    const body = JSON.parse(String(call.init?.body)) as { chat_id: number; text: string };
    assert.equal(body.chat_id, OWNER);
    assert.equal(body.text, line);
  }
});

test('splitMessage hard-splits an over-long line and keeps short lines together', () => {
  const chunks = splitMessage(`${'b'.repeat(5000)}\nend`);
  assert.deepEqual(chunks.map((c) => c.length), [4096, 904 + 1 + 3]);
  assert.equal(chunks.join('\n').replace(/\n/g, ''), `${'b'.repeat(5000)}end`);
  assert.deepEqual(splitMessage('one\ntwo'), ['one\ntwo']);
});

test('send failure throws without leaking token', async () => {
  const t = setup(() => new Response('x', { status: 400 }));
  await assert.rejects(t.telegram.send('hi'), (e: Error) => e.message === 'sendMessage failed: HTTP 400' && !e.message.includes('SECRET'));
});

test('run backs off after an error, keeps polling, stops on abort', async () => {
  const controller = new AbortController();
  const t = setup((_c, i) => {
    if (i === 0) return new Error('down');
    if (i === 1) return updatesResponse([msg(1, OWNER, 'again')]);
    controller.abort();
    return updatesResponse([]);
  });
  await t.telegram.run(controller.signal);
  assert.deepEqual(t.received, ['again']);
  assert.equal(t.events.length, 1);
});
