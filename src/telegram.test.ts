import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTelegram, splitMessage } from './telegram.js';
import { SendFailure } from './messaging/send-failure.js';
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

const MESSAGE_ID_OFFSET = 1000;

function msg(updateId: number, fromId: number, text?: string, chatType = 'private'): unknown {
  const message = { message_id: updateId + MESSAGE_ID_OFFSET, from: { id: fromId }, chat: { type: chatType }, ...(text === undefined ? {} : { text }) };
  return { update_id: updateId, message };
}

function setup(responder: Responder, onMessage: (t: string) => Promise<void> = async () => {}, backoffMs = 1) {
  const fake = makeFetch(responder);
  const events: NewEvent[] = [];
  const received: string[] = [];
  const receivedIds: number[] = [];
  const telegram = createTelegram({
    token: TOKEN,
    ownerId: OWNER,
    fetch: fake.fetch,
    onMessage: async (m) => { received.push(m.text); receivedIds.push(m.messageId); await onMessage(m.text); },
    log: (e) => events.push(e),
    backoffMs,
  });
  return { telegram, events, received, receivedIds, calls: fake.calls };
}

test('owner message calls onMessage', async () => {
  const t = setup(() => updatesResponse([msg(1, OWNER, 'hello')]));
  await t.telegram.pollOnce();
  assert.deepEqual(t.received, ['hello']);
  assert.match(t.calls[0]?.url ?? '', /getUpdates\?timeout=0&offset=0&allowed_updates=%5B%22message%22%2C%22callback_query%22%5D$/);
});

test('BULLPEN-92: a forwarded owner message is marked forwarded', async () => {
  const seen: (boolean | undefined)[] = [];
  const update = { update_id: 1, message: { message_id: 2, from: { id: OWNER }, chat: { type: 'private' }, text: '/approve 1', forward_origin: {} } };
  const viaBot = { update_id: 2, message: { message_id: 3, from: { id: OWNER }, chat: { type: 'private' }, text: '/approve 1', via_bot: { id: 9 } } };
  const telegram = createTelegram({ token: 't', ownerId: OWNER, fetch: async () => updatesResponse([update, viaBot]), onMessage: async (message) => { seen.push(message.forwarded); }, log: () => undefined });
  await telegram.pollOnce();
  assert.deepEqual(seen, [true, true]);
});

test('BULLPEN-810: a forwarded voice note is never taken as Kevin\'s own voice, whichever way Telegram marks it', async () => {
  const marks = [{ forward_origin: {} }, { forward_date: 1 }, { via_bot: { id: 9 } }, {}];
  const updates = marks.map((mark, index) => ({ update_id: index + 1, message: { message_id: index + 2, from: { id: OWNER }, chat: { type: 'private' }, voice: { file_id: `v${index}` }, ...mark } }));
  const heard: string[] = [];
  const telegram = createTelegram({ token: 't', ownerId: OWNER, fetch: async () => updatesResponse(updates), onMessage: async () => undefined, onVoice: async (voice) => { heard.push(voice.fileId); }, log: () => undefined });
  await telegram.pollOnce();
  assert.deepEqual(heard, ['v3']);
});

test('non-owner message dropped and logged telegram_rejected with sender id only', async () => {
  const t = setup(() => updatesResponse([msg(1, 99, 'hi')]));
  await t.telegram.pollOnce();
  assert.deepEqual(t.received, []);
  assert.equal(t.events.length, 1);
  assert.equal(t.events[0]?.kind, 'telegram_rejected');
  assert.deepEqual(t.events[0]?.payload, { senderId: 99 });
});

test('BULLPEN-122: in a group only Kevin passes; anyone else, a bot or an anonymous admin there is rejected (security)', async () => {
  const GROUP = -100777;
  const inTopic = (updateId: number, from: Record<string, unknown>, chatType = 'supergroup', extra: Record<string, unknown> = {}): unknown => ({
    update_id: updateId,
    message: { message_id: updateId + MESSAGE_ID_OFFSET, from, chat: { id: GROUP, type: chatType }, text: 'file this', is_topic_message: true, message_thread_id: 9, reply_to_message: { message_id: 9 }, ...extra },
  });
  const cases: [string, unknown, boolean][] = [
    ['Kevin in a project topic', inTopic(1, { id: OWNER }), true],
    ['another member', inTopic(2, { id: 99 }), false],
    ['another bot', inTopic(3, { id: 98, is_bot: true }), false],
    ['an anonymous admin, sent as the group', inTopic(4, { id: 1087968824, is_bot: true }, 'supergroup', { sender_chat: { id: GROUP } }), false],
    ['Kevin in a basic group', inTopic(5, { id: OWNER }, 'group'), false],
  ];
  for (const [name, update, passes] of cases) {
    const places: unknown[] = [];
    const events: NewEvent[] = [];
    const telegram = createTelegram({ token: 't', ownerId: OWNER, fetch: async () => updatesResponse([update]), onMessage: async (m) => { places.push(m.group); }, log: (e) => events.push(e) });
    await telegram.pollOnce();
    assert.deepEqual(places, passes ? [{ chatId: GROUP, threadId: 9 }] : [], name);
    assert.deepEqual(events.map((e) => e.kind), passes ? [] : ['telegram_rejected'], name);
  }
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
  assert.match(t.calls[1]?.url ?? '', /offset=13&allowed_updates=/);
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
  assert.match(t.calls[1]?.url ?? '', /offset=7&allowed_updates=/);
});

test('BULLPEN-57: one network error in pollOnce logs a warning, not an error, and does not throw; token never logged', async () => {
  const t = setup(() => new Error(`connect failed to https://api.telegram.org/bot${TOKEN}/getUpdates`));
  await t.telegram.pollOnce();
  assert.equal(t.events.length, 1);
  assert.equal(t.events[0]?.kind, 'warn');
  assert.ok(!JSON.stringify(t.events).includes('SECRET'));
  assert.ok(!JSON.stringify(t.events).includes('api.telegram.org'));
  assert.equal(t.telegram.lastPollOkAt(), undefined);
});

test('BULLPEN-57: three polls failing in a row raise exactly one error; a success starts the count again', async () => {
  const t = setup((_call, index) => (index === 3 ? updatesResponse([]) : new Response('bad gateway', { status: 502 })));
  for (let poll = 0; poll < 3; poll += 1) await t.telegram.pollOnce();
  assert.deepEqual(t.events.map((event) => event.kind), ['warn', 'error']);
  await t.telegram.pollOnce();
  await t.telegram.pollOnce();
  assert.deepEqual(t.events.map((event) => event.kind), ['warn', 'error'], 'no second error after one success and one failure');
});

test('http error logs method and status only', async () => {
  const t = setup(() => new Response('nope', { status: 502 }));
  await t.telegram.pollOnce();
  assert.deepEqual(t.events[0]?.payload, { message: 'getUpdates failed: HTTP 502' });
  assert.ok(!JSON.stringify(t.events).includes('SECRET'));
});

test('first poll is quick (timeout=0), later polls long-poll (timeout=50) and keep offset handling', async () => {
  const t = setup((_call, index) => updatesResponse(index === 0 ? [msg(7, OWNER, 'hi')] : []));
  assert.equal(t.telegram.lastPollOkAt(), undefined, 'no poll yet');
  await t.telegram.pollOnce();
  assert.equal(typeof t.telegram.lastPollOkAt(), 'number', 'a successful poll sets lastPollOkAt');
  await t.telegram.pollOnce();
  await t.telegram.pollOnce();
  assert.match(t.calls[0]?.url ?? '', /getUpdates\?timeout=0&offset=0&allowed_updates=%5B%22message%22%2C%22callback_query%22%5D$/);
  assert.match(t.calls[1]?.url ?? '', /getUpdates\?timeout=50&offset=8&allowed_updates=/);
  assert.match(t.calls[2]?.url ?? '', /getUpdates\?timeout=50&offset=8&allowed_updates=/);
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

test('LEON-REPLY-2: a long reply is never cut inside an emoji, so no bubble carries half a character', async () => {
  const t = setup(() => new Response(JSON.stringify({ ok: true, result: {} })));
  const text = `${'a'.repeat(4095)}\u{1F600}b`;
  await t.telegram.send(text);
  const texts = t.calls.map((call) => (JSON.parse(String(call.init?.body)) as { text: string }).text);
  assert.deepEqual(texts.map((piece) => Buffer.from(piece, 'utf8').toString('utf8') === piece), texts.map(() => true));
  assert.equal(texts.join(''), text);
  assert.ok(texts.every((piece) => piece.length <= 4096));
});

test('send marks every chunk silent only when asked', async () => {
  const t = setup(() => new Response(JSON.stringify({ ok: true, result: {} })));
  await t.telegram.send('quiet', { silent: true });
  await t.telegram.send('loud');
  const flags = t.calls.map((call) => (JSON.parse(String(call.init?.body)) as { disable_notification: boolean }).disable_notification);
  assert.deepEqual(flags, [true, false]);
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

for (const [name, failure] of [['TypeError', new TypeError('fetch failed')], ['TimeoutError', new DOMException('timed out', 'TimeoutError')]] as const) {
  test(`BULLPEN-215: run retries a getUpdates ${name} with growing backoff and picks up the message sent during the gap`, async () => {
    const controller = new AbortController();
    const at: number[] = [];
    let failureDuringGap: string | undefined;
    const t = setup((call, index) => {
      at.push(performance.now());
      if (index < 3) return failure;
      if (index === 3) failureDuringGap = t.telegram.lastPollFailure();
      const offset = Number(/offset=(\d+)/.exec(call.url)?.[1]);
      if (offset > 5) controller.abort();
      return updatesResponse(offset <= 5 ? [msg(5, OWNER, 'sent during the gap')] : []);
    }, undefined, 20);
    await t.telegram.run(controller.signal);
    assert.deepEqual(t.received, ['sent during the gap'], 'answered exactly once after recovery');
    assert.equal(failureDuringGap, `getUpdates failed: ${name}`, 'the self-check alert can name the cause');
    assert.equal(t.telegram.lastPollFailure(), undefined, 'a good poll clears it');
    const waits = [1, 2, 3].map((i) => (at[i] ?? 0) - (at[i - 1] ?? 0));
    assert.ok(waits.every((wait, i) => wait >= 20 * 2 ** i - 2), `waits grow: ${waits.join(', ')} ms`);
    assert.deepEqual(t.events.map((e) => [e.kind, e.payload['message']]), [['warn', `getUpdates failed: ${name}`], ['error', `getUpdates failed: ${name} (3 polls in a row)`]]);
  });
}

test('onMessage receives the Telegram message_id with the text', async () => {
  const t = setup(() => updatesResponse([msg(7, OWNER, 'ship it')]));
  await t.telegram.pollOnce();
  assert.deepEqual(t.received, ['ship it']);
  assert.deepEqual(t.receivedIds, [7 + MESSAGE_ID_OFFSET]);
});

test('an owner message without a numeric message_id is skipped and logged', async () => {
  const update = { update_id: 3, message: { from: { id: OWNER }, chat: { type: 'private' }, text: 'no id' } };
  const t = setup(() => updatesResponse([update]));
  await t.telegram.pollOnce();
  assert.deepEqual(t.received, []);
  assert.ok(t.events.some((e) => e.kind === 'error' && String(e.payload['message']).includes('message_id')));
});

test('send disables link previews only when asked', async () => {
  const t = setup(() => new Response(JSON.stringify({ ok: true, result: {} })));
  await t.telegram.send('plain');
  await t.telegram.send('link', { noLinkPreview: true });
  const bodies = t.calls.map((call) => JSON.parse(String(call.init?.body)) as { link_preview_options?: { is_disabled: boolean } });
  assert.equal(bodies[0]?.link_preview_options, undefined);
  assert.deepEqual(bodies[1]?.link_preview_options, { is_disabled: true });
});

test('BULLPEN-100: send returns each bubble\'s message_id; edit replaces the text and drops the buttons; a failed edit names the status only', async () => {
  let nextId = 700;
  let edits = 0;
  const t = setup((call) => (call.url.endsWith('/editMessageText') && edits++ > 0
    ? new Response('{}', { status: 400 })
    : new Response(JSON.stringify({ ok: true, result: { message_id: nextId++ } }))));
  assert.deepEqual(await t.telegram.send(`${'a'.repeat(4096)}\nb`), [700, 701]);
  await t.telegram.edit(700, 'BULLPEN-62: question\nStatus: done');
  assert.match(t.calls[2]?.url ?? '', /\/editMessageText$/);
  assert.deepEqual(JSON.parse(String(t.calls[2]?.init?.body)), { chat_id: OWNER, message_id: 700, text: 'BULLPEN-62: question\nStatus: done', reply_markup: { inline_keyboard: [] } });
  await assert.rejects(t.telegram.edit(700, 'again'), (error: Error) => error.message === 'editMessageText failed: HTTP 400' && !error.message.includes(TOKEN));
});

test('sendTyping posts sendChatAction typing to the owner chat; failures name the status only (BULLPEN-39)', async () => {
  const t = setup((_c, i) => (i === 0 ? new Response(JSON.stringify({ ok: true, result: true })) : new Response('no', { status: 429 })));
  await t.telegram.sendTyping(new AbortController().signal);
  assert.match(t.calls[0]?.url ?? '', /\/sendChatAction$/);
  assert.deepEqual(JSON.parse(String(t.calls[0]?.init?.body)), { chat_id: OWNER, action: 'typing' });
  await assert.rejects(t.telegram.sendTyping(new AbortController().signal), (e: Error) => e.message === 'sendChatAction failed: HTTP 429' && !e.message.includes('SECRET'));
});

test('BULLPEN-90: sendPhotos posts one album to the owner chat, caption on the first photo; failures name the status only', async () => {
  const t = setup((_c, i) => (i < 2 ? new Response(JSON.stringify({ ok: true, result: [] })) : new Response('no', { status: 500 })));
  await t.telegram.sendPhotos('Live now: a timer', [new Uint8Array([1]), new Uint8Array([2])]);
  assert.match(t.calls[0]?.url ?? '', /\/sendMediaGroup$/);
  const form = t.calls[0]?.init?.body as FormData;
  assert.equal(form.get('chat_id'), String(OWNER));
  assert.deepEqual(JSON.parse(String(form.get('media'))), [
    { type: 'photo', media: 'attach://photo0', caption: 'Live now: a timer' },
    { type: 'photo', media: 'attach://photo1' },
  ]);
  assert.ok(form.get('photo1') instanceof Blob);
  await t.telegram.sendPhotos('Home page', [new Uint8Array([1])], { chatId: -100777, threadId: 55 });
  assert.match(t.calls[1]?.url ?? '', /\/sendPhoto$/);
  const single = t.calls[1]?.init?.body as FormData;
  assert.deepEqual([single.get('chat_id'), single.get('message_thread_id'), single.get('caption'), single.get('photo') instanceof Blob], ['-100777', '55', 'Home page', true]);
  await assert.rejects(t.telegram.sendPhotos('x', [new Uint8Array([1]), new Uint8Array([2])]), (e: Error) => e.message === 'sendMediaGroup failed: HTTP 500' && !e.message.includes('SECRET'));
});

test('BULLPEN-124: setProfilePhoto uploads a static setMyProfilePhoto, setChatPhoto the group photo; failures name the status only', async () => {
  const ok = (): Response => new Response(JSON.stringify({ ok: true, result: true }));
  const t = setup((_c, i) => (i < 2 ? ok() : new Response('no', { status: 400 })));
  await t.telegram.setProfilePhoto(new Uint8Array([0x89, 0x50]));
  assert.match(t.calls[0]?.url ?? '', /\/setMyProfilePhoto$/);
  const profile = t.calls[0]?.init?.body as FormData;
  assert.deepEqual(JSON.parse(String(profile.get('photo'))), { type: 'static', photo: 'attach://portrait' });
  assert.equal((profile.get('portrait') as Blob).type, 'image/png');
  await t.telegram.setChatPhoto(-100777, new Uint8Array([0xff, 0xd8]));
  assert.match(t.calls[1]?.url ?? '', /\/setChatPhoto$/);
  const chat = t.calls[1]?.init?.body as FormData;
  assert.equal(chat.get('chat_id'), '-100777');
  assert.equal((chat.get('photo') as Blob).type, 'image/jpeg');
  await assert.rejects(t.telegram.setProfilePhoto(new Uint8Array([1])), (e: Error) => e.message === 'setMyProfilePhoto failed: HTTP 400' && !e.message.includes('SECRET'));
  await assert.rejects(t.telegram.setChatPhoto(1, new Uint8Array([1])), (e: Error) => e.message === 'setChatPhoto failed: HTTP 400' && !e.message.includes('SECRET'));
});

test('LEON-REPLY-7: a long reply with one part Telegram refuses still sends the other parts, and says which part is missing', async () => {
  const parts = ['a'.repeat(4000), 'b'.repeat(4000), 'c'.repeat(4000)];
  const buttons = [{ label: 'Yes', data: 'ask:1:0' }];
  for (const refused of [0, 1, 2]) {
    const t = setup((call) => {
      const body = JSON.parse(String(call.init?.body)) as { text: string };
      return body.text === parts[refused] ? new Response('bad', { status: 400 }) : new Response(JSON.stringify({ ok: true, result: { message_id: 5 } }));
    });
    await t.telegram.send(parts.join('\n'), { buttons });
    const sent = t.calls.map((call) => JSON.parse(String(call.init?.body)) as { text: string; reply_markup?: unknown }).filter((body) => body.text !== parts[refused]);
    const label = `part ${refused + 1} refused`;
    assert.deepEqual(sent.map((body) => body.text.slice(0, 1)), parts.map((part, index) => (index === refused ? '(' : part.slice(0, 1))), label);
    assert.match(sent[refused]?.text ?? '', new RegExp(`part ${refused + 1} of 3`, 'i'), label);
    assert.ok(sent[2]?.reply_markup !== undefined, label);
    assert.ok(t.events.some((event) => event.kind === 'error' && /HTTP 400/.test(String(event.payload['message']))), label);
  }
});

test('BULLPEN-443: when the missing-part note is refused too, the later parts still go out and the send still fails', async () => {
  const parts = ['a'.repeat(4000), 'b'.repeat(4000), 'c'.repeat(4000)];
  const t = setup((call) => {
    const { text } = JSON.parse(String(call.init?.body)) as { text: string };
    const refused = text === parts[0] || text.startsWith('(');
    return refused ? new Response('bad', { status: 400 }) : new Response(JSON.stringify({ ok: true, result: { message_id: 5 } }));
  });
  await assert.rejects(t.telegram.send(parts.join('\n')), (error: Error) => error instanceof SendFailure && !error.retryable && /HTTP 400/.test(error.message));
  const sent = t.calls.map((call) => (JSON.parse(String(call.init?.body)) as { text: string }).text.slice(0, 1));
  assert.deepEqual(sent, ['a', '(', 'b', 'c']);
});

test('BULLPEN-196: clearing buttons a second tap already cleared is not an error; any other 400 still is', async () => {
  const tap = { update_id: 1, callback_query: { id: 'c1', data: 'ask:1:0', from: { id: OWNER }, message: { message_id: 7, chat: { id: OWNER, type: 'private' } } } };
  const cases: [string, string[]][] = [
    ['Bad Request: message is not modified: specified new message content and reply markup are exactly the same', []],
    ['Bad Request: message to edit not found', ['acknowledgeTap']],
  ];
  for (const [description, errors] of cases) {
    const t = setup((call) => {
      if (call.url.includes('getUpdates')) return updatesResponse([tap]);
      if (call.url.includes('editMessageReplyMarkup')) return new Response(JSON.stringify({ ok: false, description }), { status: 400 });
      return updatesResponse([]);
    });
    await t.telegram.pollOnce();
    assert.ok(t.calls.some((call) => call.url.includes('editMessageReplyMarkup')), description);
    assert.deepEqual(t.events.filter((event) => event.kind === 'error').map((event) => event.payload['message']), errors.map(() => 'editMessageReplyMarkup failed: HTTP 400'), description);
  }
});

test('BULLPEN-196: a dropped getUpdates connection logs one short line with the network code and never the URL', async () => {
  const dropped = new TypeError('fetch failed', { cause: Object.assign(new Error(`read ECONNRESET https://api.telegram.org/bot${TOKEN}/getUpdates`), { code: 'ECONNRESET' }) });
  const t = setup((_call, index) => (index === 0 ? dropped : updatesResponse([msg(4, OWNER, 'still here')])));
  await t.telegram.pollOnce();
  await t.telegram.pollOnce();
  assert.deepEqual(t.events.map((event) => [event.kind, event.payload['message']]), [['warn', 'getUpdates failed: TypeError (ECONNRESET)']]);
  assert.deepEqual(t.received, ['still here']);
});
