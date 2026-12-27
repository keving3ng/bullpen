import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTelegram, phoneChunks } from './telegram.js';
import type { OwnerButtonTap } from './telegram.js';
import type { NewEvent } from './store/events.js';

const TOKEN = '123456:SECRET-token';
const OWNER = 42;

interface Call { url: string; body: Record<string, unknown> | undefined }

function setup(updates: unknown[], failures: Record<string, number[]> = {}) {
  const calls: Call[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ url: String(input), body });
    if (String(input).includes('getUpdates')) return new Response(JSON.stringify({ ok: true, result: updates }));
    const status = failures[String(input).split('/').at(-1) ?? '']?.shift();
    if (status !== undefined) return new Response(JSON.stringify({ ok: false }), { status });
    return new Response(JSON.stringify({ ok: true, result: true }));
  }) as typeof fetch;
  const events: NewEvent[] = [];
  const taps: OwnerButtonTap[] = [];
  const messages: string[] = [];
  const telegram = createTelegram({
    token: TOKEN,
    ownerId: OWNER,
    fetch: fakeFetch,
    onMessage: async (m) => { messages.push(m.text); },
    onButton: async (tap) => { taps.push(tap); },
    log: (e) => events.push(e),
    backoffMs: 1,
    sendRetryDelaysMs: [0, 0],
  });
  return { telegram, calls, events, taps, messages };
}

function tap(updateId: number, fromId: number, data: string, chatType = 'private'): unknown {
  return { update_id: updateId, callback_query: { id: `cb${updateId}`, from: { id: fromId }, data, message: { message_id: 500, chat: { id: fromId, type: chatType } } } };
}

test("Kevin's tap is acknowledged, its buttons removed, and routed to onButton; BULLPEN-53: a failed acknowledgement is retried while retryable, and the buttons are removed even if it never succeeds", async () => {
  const cases: [Record<string, number[]>, string[]][] = [
    [{}, ['answerCallbackQuery', 'editMessageReplyMarkup']],
    [{ answerCallbackQuery: [502, 500] }, ['answerCallbackQuery', 'answerCallbackQuery', 'answerCallbackQuery', 'editMessageReplyMarkup']],
    [{ answerCallbackQuery: [400], editMessageReplyMarkup: [429] }, ['answerCallbackQuery', 'editMessageReplyMarkup', 'editMessageReplyMarkup']],
    [{ answerCallbackQuery: [502, 502, 502] }, ['answerCallbackQuery', 'answerCallbackQuery', 'answerCallbackQuery', 'editMessageReplyMarkup']],
  ];
  for (const [failures, expected] of cases) {
    const t = setup([tap(1, OWNER, 'ask:7:1')], failures);
    await t.telegram.pollOnce();
    const methods = t.calls.slice(1).map((call) => call.url.split('/').at(-1));
    assert.deepEqual(methods, expected, JSON.stringify(failures));
    assert.deepEqual(t.taps, [{ data: 'ask:7:1', messageId: 500 }], JSON.stringify(failures));
    assert.deepEqual(t.messages, []);
    assert.deepEqual(t.calls.at(-1)?.body, { chat_id: OWNER, message_id: 500, reply_markup: { inline_keyboard: [] } });
  }
});

test('BULLPEN-183, BULLPEN-235: a question-series tap and a queue Next tap keep the buttons (code edits the message itself); BULLPEN-423: so does an Undo on the list of steps', async () => {
  for (const data of ['aqs:7:0:1', 'dq:next:7', 'undo:7:list']) {
    const t = setup([tap(1, OWNER, data)]);
    await t.telegram.pollOnce();
    assert.deepEqual(t.calls.slice(1).map((call) => call.url.split('/').at(-1)), ['answerCallbackQuery'], data);
    assert.deepEqual(t.taps, [{ data, messageId: 500 }]);
    await t.telegram.setButtons(500, [{ label: 'Yes', data: 'ask:7:0' }]);
    assert.deepEqual(t.calls.at(-1)?.body, { chat_id: OWNER, message_id: 500, reply_markup: { inline_keyboard: [[{ text: 'Yes', callback_data: 'ask:7:0' }]] } });
  }
});

test('a tap from anyone else, or from a group chat, is rejected and never routed (BULLPEN-122)', async () => {
  const t = setup([tap(1, 99, 'ask:7:0'), tap(2, OWNER, 'ask:7:0', 'group'), tap(3, 99, 'ask:7:0', 'supergroup')]);
  await t.telegram.pollOnce();
  assert.deepEqual(t.taps, []);
  assert.deepEqual(t.events.map((e) => e.kind), ['telegram_rejected', 'telegram_rejected', 'telegram_rejected']);
  assert.equal(t.calls.length, 1);
});

test('BULLPEN-122: Kevin\'s tap in a group topic is routed with its place, and its buttons are removed in that chat', async () => {
  const message = { message_id: 500, chat: { id: -100777, type: 'supergroup' }, is_topic_message: true, message_thread_id: 9 };
  const t = setup([{ update_id: 1, callback_query: { id: 'cb1', from: { id: OWNER }, data: 'ask:7:0', message } }]);
  await t.telegram.pollOnce();
  assert.deepEqual(t.taps, [{ data: 'ask:7:0', messageId: 500, group: { chatId: -100777, threadId: 9 } }]);
  assert.equal(t.calls.find((call) => call.url.endsWith('/editMessageReplyMarkup'))?.body?.['chat_id'], -100777);
});

test('send attaches buttons, one per row, to the last bubble only', async () => {
  const t = setup([]);
  const long = ['Section one line.', 'x'.repeat(1190), 'Section three.'].join('\n\n');
  await t.telegram.send(long, { layout: true, buttons: [{ label: 'Ship it', data: 'ask:1:0' }, { label: 'Hold', data: 'ask:1:1' }] });
  const sends = t.calls.filter((call) => call.url.endsWith('/sendMessage'));
  assert.ok(sends.length >= 2);
  assert.equal(sends[0]?.body?.['reply_markup'], undefined);
  assert.deepEqual(sends.at(-1)?.body?.['reply_markup'], { inline_keyboard: [[{ text: 'Ship it', callback_data: 'ask:1:0' }], [{ text: 'Hold', callback_data: 'ask:1:1' }]] });
});

test('send refuses button data over 64 bytes before sending anything', async () => {
  const t = setup([]);
  await assert.rejects(t.telegram.send('Pick one', { buttons: [{ label: 'A', data: 'x'.repeat(65) }] }), /over 64 bytes/);
  assert.equal(t.calls.length, 0);
});

test('without layout, text is sent exactly as written', async () => {
  const t = setup([]);
  const exact = '**Approve rule #5?** Reply /approve 5\n\n\n\nRule text: "Deploy, then notify. Always."';
  await t.telegram.send(exact);
  const sends = t.calls.filter((call) => call.url.endsWith('/sendMessage'));
  assert.deepEqual(sends.map((call) => call.body?.['text']), [exact]);
});

test('phoneChunks lays out and splits a wall of text', () => {
  const wall = `**What broke:** ${'The deploy fails on the host. '.repeat(8)}\n\n\n\n## Next\n- Kevin decides.`;
  const chunks = phoneChunks(wall);
  assert.equal(chunks.length, 1);
  assert.doesNotMatch(chunks[0] ?? '', /\*\*|##|\n{3,}/);
  assert.ok((chunks[0] ?? '').split('\n').every((line) => line.length <= 160));
});

test('BULLPEN-409: phoneChunks preserves blank lines inside fenced code', () => {
  const text = 'Run this:\n\n```\nfirst\n\n\nsecond\n```';
  assert.deepEqual(phoneChunks(text), [text]);
  const block = `\`\`\`\n${'a'.repeat(700)}\n\n\n\n${'b'.repeat(700)}\n\`\`\``;
  assert.deepEqual(phoneChunks(`Run this:\n\n${block}`), ['Run this:', block]);
});

test('a triage button tapped by anyone but Kevin is never routed', async () => {
  const t = setup([tap(1, 99, 'triage:7:0'), tap(2, OWNER, 'triage:7:0', 'group')]);
  await t.telegram.pollOnce();
  assert.deepEqual(t.taps, []);
});
