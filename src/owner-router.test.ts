import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { insertDraft, setDraftDocId } from './blog/posts.js';
import { getDirective, proposeStandingDirective, seedDirectiveZero } from './directives.js';
import type { TurnOrigin } from './leon/turn-context.js';
import type { Notice } from './messaging/notifier.js';
import { createNotifier } from './messaging/notifier.js';
import { createOwnerMessageRouter } from './owner-router.js';
import { bindToolsToTurn } from './leon/agent.js';
import { TurnContext } from './leon/turn-context.js';
import { createLeonNotify } from './leon/turn-notices.js';
import { recordLessons } from './lessons/propose.js';
import { lessonsFor } from './lessons/store.js';
import { saveHandoff } from './store/handoffs.js';
import { openDatabase } from './store/db.js';
import { appendEvent } from './store/events.js';
import { Redactor } from './store/redact.js';
import { SHIP_SYNTAX_REPLY, SHIP_UNAVAILABLE_REPLY } from './ship-command.js';
import type { ShipRequest } from './ship-command.js';
import type { OwnerMessage } from './telegram.js';

interface Setup {
  db: ReturnType<typeof openDatabase>;
  redactor: Redactor;
  calls: [string, TurnOrigin][];
  notices: Notice[];
  route: ReturnType<typeof createOwnerMessageRouter>;
}

function setup(releaseNow?: (request: ShipRequest) => Promise<void>): Setup {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  seedDirectiveZero(db);
  const calls: [string, TurnOrigin][] = [];
  const leon = {
    handle: async (text: string, origin: TurnOrigin): Promise<string> => {
      calls.push([text, origin]);
      return 'leon reply';
    },
  };
  const notices: Notice[] = [];
  const notifier = {
    notify: async (notice: Notice): Promise<'sent'> => {
      notices.push(notice);
      return 'sent';
    },
  };
  return { db, redactor, calls, notices, route: createOwnerMessageRouter({ db, redactor, leon, notifier, holds: { tz: 'America/Toronto', now: () => new Date(), lookupTicket: async () => 'exists' }, ...(releaseNow === undefined ? {} : { releaseNow }) }) };
}

test('/approve is answered by Bullpen and never reaches Leon', async () => {
  const { db, redactor, calls, notices, route } = setup();
  const proposed = proposeStandingDirective(db, redactor, 'Keep deps patched');
  await route({ text: `/approve ${proposed.id}`, messageId: 5 });
  assert.deepEqual(notices, [{ kind: 'command_reply', text: `Standing rule #${proposed.id} is active: "Keep deps patched"` }]);
  assert.equal(getDirective(db, proposed.id)?.active, true);
  assert.deepEqual(calls, []);
});

test('any other message is a Leon turn with a kevin_telegram origin carrying the exact message id', async () => {
  const { calls, notices, route } = setup();
  await route({ text: 'hello', messageId: 4242 });
  assert.deepEqual(notices, [{ kind: 'conversation_reply', text: 'leon reply' }]);
  assert.deepEqual(calls, [['hello', { kind: 'kevin_telegram', messageId: 4242, text: 'hello' }]]);
  await route({ text: 'theirs', messageId: 4243, sentAt: '2026-12-28T10:00:00.000Z', forwarded: true });
  assert.deepEqual(calls[1]?.[1], { kind: 'kevin_telegram', messageId: 4243, text: 'theirs', voice: true, forwarded: true, sentAt: '2026-12-28T10:00:00.000Z' }, 'BULLPEN-696: the turn keeps when the message was sent and that it was forwarded');
});

test('a near-miss command gets the syntax reply and never reaches Leon', async () => {
  const { calls, notices, route } = setup();
  await route({ text: '/approve #3', messageId: 6 });
  assert.equal(notices[0]?.kind, 'command_reply');
  assert.match(notices[0]?.text ?? '', /^Use exactly \/approve <id>/);
  assert.deepEqual(calls, []);
});

test('/publish is answered by Bullpen with the configured publisher and never reaches Leon', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const id = insertDraft(db, { title: 'Flaky tests', slug: 'flaky-tests', body: 'A clean post.' }, new Date());
  setDraftDocId(db, id, 'DOC-1');
  const calls: string[] = [];
  const notices: Notice[] = [];
  const published: number[] = [];
  const route = createOwnerMessageRouter({
    db,
    redactor,
    leon: { handle: async (text: string): Promise<string> => { calls.push(text); return 'leon reply'; } },
    notifier: { notify: async (notice: Notice): Promise<'sent'> => { notices.push(notice); return 'sent'; } },
    publishBlogPost: async (publishId) => { published.push(publishId); return 'published'; },
    holds: { tz: 'America/Toronto', now: () => new Date(), lookupTicket: async () => 'exists' },
  });
  await route({ text: `/publish ${id}`, messageId: 9 });
  assert.deepEqual(published, [id]);
  assert.deepEqual(notices, [{ kind: 'command_reply', text: `Blog post #${id} is published on kgeng.dev.` }]);
  assert.deepEqual(calls, []);
});

test('/hold and its near misses are answered by Bullpen and never reach Leon', async () => {
  const s = setup();
  await s.route({ text: '/hold VIVI-73', messageId: 1 });
  await s.route({ text: '/hold VIVI-73 tonight', messageId: 2 });
  assert.deepEqual(s.calls, []);
  assert.equal(s.notices.length, 2);
  assert.match(s.notices[0]?.text ?? '', /^VIVI-73 is on hold until released/);
  assert.match(s.notices[1]?.text ?? '', /^Use exactly \/hold/);
});

test('BULLPEN-176: a typed /handoffs sends the brief word for word and never reaches Leon; a voice message does', async () => {
  const s = setup();
  const brief = 'Read src/app.ts at commit 63867ed.';
  saveHandoff(s.db, { ticket: 'SITE-1', title: 'Layout', setBy: 'leon', setAt: '2026-12-28T10:00:00Z', why: 'x', brief });
  await s.route({ text: '/handoffs SITE-1', messageId: 1 });
  assert.deepEqual(s.calls, []);
  assert.deepEqual(s.notices, [{ kind: 'command_reply', text: brief, verbatim: true }]);
  await s.route({ text: '/handoffs SITE-1', messageId: 2, voice: true });
  assert.equal(s.calls.length, 1);
});

test('BULLPEN-89: /web sends the chat login link without a preview and never stores the token', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const sent: { text: string; noLinkPreview: boolean }[] = [];
  const notifier = createNotifier({
    db,
    redactor,
    tz: 'America/Toronto',
    now: () => new Date('2026-12-03T19:00:00Z'),
    send: async (text, opts) => { sent.push({ text, noLinkPreview: opts.noLinkPreview === true }); },
  });
  const leon = { handle: async (): Promise<string> => 'leon reply' };
  const route = createOwnerMessageRouter({ db, redactor, leon, notifier, holds: { tz: 'America/Toronto', now: () => new Date(), lookupTicket: async () => 'exists' } });
  await route({ text: '/web', messageId: 9 });
  assert.equal(sent.length, 1);
  assert.match(sent[0]?.text ?? '', /\/login\?t=[0-9a-f]{64} within 10 minutes\.$/);
  assert.equal(sent[0]?.noLinkPreview, true);
  const stored = JSON.stringify([db.prepare('SELECT * FROM notices').all(), db.prepare('SELECT * FROM events').all()]);
  assert.doesNotMatch(stored, /[0-9a-f]{64}/);
  assert.match(stored, /\[web address and chat login link sent\]/);
});

test('a Leon turn runs inside the typing indicator, which ends only after the reply is sent (BULLPEN-39)', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  seedDirectiveZero(db);
  const steps: string[] = [];
  const leon = { handle: async (): Promise<string> => { steps.push('leon'); return 'leon reply'; } };
  const notifier = { notify: async (): Promise<'sent'> => { steps.push('reply sent'); return 'sent'; } };
  const typing = async <T>(work: () => Promise<T>): Promise<T> => {
    steps.push('typing on');
    try {
      return await work();
    } finally {
      steps.push('typing off');
    }
  };
  const route = createOwnerMessageRouter({ db, redactor, leon, notifier, typing, holds: { tz: 'America/Toronto', now: () => new Date(), lookupTicket: async () => 'exists' } });
  await route({ text: 'hello', messageId: 1 });
  assert.deepEqual(steps, ['typing on', 'leon', 'reply sent', 'typing off']);
  steps.length = 0;
  await route({ text: '/approve 99999999999999999999', messageId: 2 });
  assert.deepEqual(steps, ['reply sent'], 'owner commands are answered at once, without the indicator');
});

test('BULLPEN-66: the ticket-answer hook sees Kevin\'s text and tap, and its note is appended to Leon\'s turn', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const calls: string[] = [];
  const seen: unknown[] = [];
  const leon = { handle: async (text: string): Promise<string> => { calls.push(text); return 'ok'; } };
  const notifier = { notify: async (): Promise<'sent'> => 'sent' };
  const route = createOwnerMessageRouter({
    db, redactor, leon, notifier, holds: { tz: 'UTC', now: () => new Date(), lookupTicket: async () => 'exists' },
    ticketAnswers: async (reply, origin) => {
      seen.push([reply, origin.kind]);
      return reply.askTap === undefined ? undefined : 'Bullpen (code, on Kevin\'s answer): moved';
    },
  });
  await route({ text: 'hello', messageId: 1 });
  await route({ text: 'Kevin tapped option 1', messageId: 2, askTap: { eventId: 9, optionIndex: 0 } });
  assert.deepEqual(calls, ['hello', 'Kevin tapped option 1\n\nBullpen (code, on Kevin\'s answer): moved']);
  assert.deepEqual(seen, [[{ text: 'hello' }, 'kevin_telegram'], [{ text: 'Kevin tapped option 1', askTap: { eventId: 9, optionIndex: 0 } }, 'kevin_telegram']]);
});

test('BULLPEN-198: a tap carries the option Kevin chose, read from the stored question, into Leon\'s turn', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const origins: TurnOrigin[] = [];
  const leon = { handle: async (_text: string, origin: TurnOrigin): Promise<string> => { origins.push(origin); return 'ok'; } };
  const route = createOwnerMessageRouter({ db, redactor, leon, notifier: { notify: async (): Promise<'sent'> => 'sent' }, holds: { tz: 'UTC', now: () => new Date(), lookupTicket: async () => 'exists' } });
  const ask = appendEvent(db, redactor, { actor: 'leon', kind: 'ask', payload: { question: 'Eleven fixes from outside?', options: ['Add to the queue', 'Start now', 'Not now'] } });
  await route({ text: 'Kevin tapped option 1', messageId: 2, askTap: { eventId: ask, optionIndex: 0 } });
  await route({ text: 'Add to the queue', messageId: 3 });
  assert.deepEqual(origins.map((origin) => origin.kind === 'kevin_telegram' ? origin.outsideAnswer : 'none'), ['Add to the queue', undefined], 'typed text is never a tapped option');
});

test('BULLPEN-456: a tap carries the tickets its own question was about, and no others', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const origins: TurnOrigin[] = [];
  const leon = { handle: async (_text: string, origin: TurnOrigin): Promise<string> => { origins.push(origin); return 'ok'; } };
  const route = createOwnerMessageRouter({ db, redactor, leon, notifier: { notify: async (): Promise<'sent'> => 'sent' }, holds: { tz: 'UTC', now: () => new Date(), lookupTicket: async () => 'exists' } });
  const options = ['Add to the queue', 'Start now', 'Not now'];
  const one = appendEvent(db, redactor, { actor: 'leon', kind: 'ask', ticket: 'POUR-1', payload: { question: 'Start POUR-1? It unblocks POUR-2.', options } });
  const two = appendEvent(db, redactor, { actor: 'leon', kind: 'ask', payload: { question: 'POUR-3 and pour-4 are from outside. Add them?', options } });
  const none = appendEvent(db, redactor, { actor: 'leon', kind: 'ask', payload: { question: 'Eleven fixes from outside?', options } });
  for (const eventId of [one, two, none]) await route({ text: 'Kevin tapped option 2', messageId: eventId, askTap: { eventId, optionIndex: 1 } });
  assert.deepEqual(origins.map((origin) => origin.kind === 'kevin_telegram' ? origin.answered?.tickets : 'none'), [['POUR-1'], ['POUR-3', 'POUR-4'], []]);
});

test('BULLPEN-693: a typed yes to Leon\'s question with several choices and no recommendation tells Leon to ask which one', async () => {
  const cases: ReadonlyArray<readonly [string, string[], boolean, string?]> = [
    ['two choices', ['Blue', 'Green'], true],
    ['another bare yes', ['Blue', 'Green'], true, 'yes, go ahead'],
    ['a thumbs-up', ['Blue', 'Green'], true, '👍'],
    ...['ya', 'yes sir', 'ok then', "yes let's do it", '👌'].map((words): [string, string[], boolean, string] => [words, ['Blue', 'Green'], true, words]),
    ['no listed options', [], false],
    ['one choice goes ahead', ['Paint it', 'Not now'], false],
  ];
  for (const [name, options, asksWhich, text = 'yes'] of cases) {
    const db = openDatabase(':memory:');
    const redactor = new Redactor();
    const heard: string[] = [];
    const leon = { handle: async (text: string): Promise<string> => { heard.push(text); return 'ok'; } };
    const route = createOwnerMessageRouter({ db, redactor, leon, notifier: { notify: async (): Promise<'sent'> => 'sent' }, holds: { tz: 'UTC', now: () => new Date(), lookupTicket: async () => 'exists' } });
    appendEvent(db, redactor, { actor: 'leon', kind: 'ask', payload: { question: 'Paint the shed?', options } });
    await route({ text, messageId: 5 });
    assert.equal((heard[0] ?? '').includes('Ask him which one.'), asksWhich, name);
  }
});

test('BULLPEN-456, BULLPEN-471: a typed yes carries only the question it answers into Leon\'s turn', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const origins: TurnOrigin[] = [];
  const leon = { handle: async (_text: string, origin: TurnOrigin): Promise<string> => { origins.push(origin); return 'ok'; } };
  const route = createOwnerMessageRouter({ db, redactor, leon, notifier: { notify: async (): Promise<'sent'> => 'sent' }, holds: { tz: 'UTC', now: () => new Date(), lookupTicket: async () => 'exists' } });
  appendEvent(db, redactor, { actor: 'leon', kind: 'ask', ticket: 'POUR-1', payload: { ticket: 'POUR-1', question: 'Start POUR-1?', options: ['Not now', 'Start now'], resolving: [1], recommended: { option: 'Not now', reason: 'Busy.' } } });
  const cases: ReadonlyArray<readonly [string, unknown]> = [
    ['yes POUR-1', { tickets: ['POUR-1'], declined: true }],
    ['sure, go ahead POUR-9', { tickets: ['POUR-9'], unasked: true }],
    ['yes', { tickets: ['POUR-1'], declined: true }],
    ['no POUR-9', { tickets: ['POUR-9'], declined: true, no: true }],
    ['yes POUR-9?', { tickets: ['POUR-9'], declined: true }],
    ['yes please POUR-9', { tickets: ['POUR-9'], unasked: true }],
    ['👍 POUR-9', { tickets: ['POUR-9'], unasked: true }],
    ['thanks POUR-9', { tickets: ['POUR-9'], declined: true }],
    ['POUR-9: accept it as is', { tickets: ['POUR-9'], unasked: true }],
    ['POUR-9: go', undefined],
    ['yes do POUR-9', undefined],
    ['add POUR-9 to the queue', undefined],
    ['start now POUR-9', undefined],
    ['go ahead POUR-9', { tickets: ['POUR-9'], unasked: true }],
    ['do it POUR-9', { tickets: ['POUR-9'], unasked: true }],
    ['do POUR-9', undefined],
    ['start those anyway', undefined],
    ['queue the audit fixes', undefined],
    ['build a status page', undefined],
    ['work on the exporter', undefined],
    ['👎 POUR-9', { tickets: ['POUR-9'], declined: true, no: true }],
    ['nah POUR-1', { tickets: ['POUR-1'], declined: true, no: true }],
    ['POUR-1: no', { tickets: ['POUR-1'], option: 'POUR-1: no', declined: true, no: true }],
    ['don\'t ever deploy anything on a Friday afternoon again', undefined],
    ['leave a comment on POUR-9', undefined],
    ['don\'t forget to start POUR-9', undefined],
    ['skip the tests on POUR-9', undefined],
    ['no, start it', undefined],
    ['no, do both', undefined],
    ['no, do option 2', undefined],
    ['no, ship the fix', undefined],
    ['no, do it later', { tickets: ['POUR-1'], declined: true, no: true }],
    ['no, start tomorrow', { tickets: ['POUR-1'], declined: true, no: true }],
    ['no, start POUR-9', undefined],
    ['no, cancel POUR-9', undefined],
    ['don\'t hold POUR-9, release it', undefined],
    ['skip POUR-8 and start POUR-9', undefined],
    ['no, build a csv export instead', undefined],
    ['nah', { tickets: ['POUR-1'], declined: true, no: true }],
    ['Not now POUR-50', { tickets: ['POUR-50'], declined: true, no: true }],
    ['not yet', { tickets: ['POUR-1'], declined: true, no: true }],
    ['don\'t start it', { tickets: ['POUR-1'], declined: true, no: true }],
    ['please summarise what every project did today', undefined],
    ['Not now', { tickets: ['POUR-1'], option: 'Not now', declined: true, no: true }],
    ['Start now', { tickets: ['POUR-1'], option: 'Start now' }],
    ['queue POUR-1 and POUR-2', undefined],
  ];
  for (const [index, [text]] of cases.entries()) await route({ text, messageId: index + 1 });
  assert.deepEqual(origins.map((origin) => origin.kind === 'kevin_telegram' ? origin.answered : 'none'), cases.map(([, answered]) => answered));
});

test('BULLPEN-471: "no, go ahead", "no, do it" and "no, ship it" refuse the open question, with or without a word the bare-answer list lacks', async () => {
  const redactor = new Redactor();
  for (const text of ['no, go ahead', 'no, do it', 'no, ship it', 'no, go ahead now', 'no, do it now', 'no, ship it today']) {
    const db = openDatabase(':memory:');
    const origins: TurnOrigin[] = [];
    const leon = { handle: async (_text: string, origin: TurnOrigin): Promise<string> => { origins.push(origin); return 'ok'; } };
    const route = createOwnerMessageRouter({ db, redactor, leon, notifier: { notify: async (): Promise<'sent'> => 'sent' }, holds: { tz: 'UTC', now: () => new Date(), lookupTicket: async () => 'exists' } });
    appendEvent(db, redactor, { actor: 'leon', kind: 'ask', ticket: 'POUR-1', payload: { question: 'Start POUR-1?', options: ['Start it', 'Wait'] } });
    await route({ text, messageId: 1 });
    const [origin] = origins;
    assert.deepEqual(origin?.kind === 'kevin_telegram' ? origin.answered : 'none', { tickets: ['POUR-1'], declined: true, no: true }, text);
  }
});

test('BULLPEN-456: a question with no ticket field still limits the answer to what it offered', async () => {
  const redactor = new Redactor();
  const options = ['Add to the queue', 'Start now', 'Not now'];
  const outside = { question: 'POUR-21 is from outside. Add it?', options, recommended: { option: 'Add to the queue', reason: 'Small.' } };
  const cancel = { question: 'POUR-21 is stale. Cancel it?', options: ['Cancel it', 'Keep it'] };
  const cases: ReadonlyArray<readonly [string, typeof cancel | typeof outside, { text: string; tap?: number; stale?: boolean }, unknown]> = [
    ['typed Not now', outside, { text: 'Not now' }, { tickets: ['POUR-21'], option: 'Not now', declined: true, no: true }],
    ['typed Start now', outside, { text: 'start now.' }, { tickets: ['POUR-21'], option: 'Start now' }],
    ['typed Not now where it is not offered', { question: 'Start POUR-21?', options: ['Start it', 'Wait'] }, { text: 'Not now' }, { tickets: ['POUR-21'], declined: true, no: true }],
    ['typed Start now after he spoke again', outside, { text: 'Start now', stale: true }, { tickets: [], declined: true, no: true }],
    ['yes to a recommended queue', outside, { text: 'yes POUR-21' }, { tickets: ['POUR-21'], option: 'Add to the queue' }],
    ['no', outside, { text: 'no thanks' }, { tickets: ['POUR-21'], declined: true, no: true }],
    ['tap Cancel it', cancel, { text: 'Kevin tapped option 1', tap: 0 }, { tickets: ['POUR-21'], option: 'Cancel it', closes: 'cancelled' }],
    ['tap Yes, cancel it', { question: 'Cancel POUR-21?', options: ['Yes, cancel it', 'Keep it'] }, { text: 'Kevin tapped option 1', tap: 0 }, { tickets: ['POUR-21'], option: 'Yes, cancel it', closes: 'cancelled' }],
    ['tap a close that names one of two', { question: 'POUR-21 duplicates POUR-30. Cancel POUR-21?', options: ['Cancel POUR-21', 'Keep it'] }, { text: 'Kevin tapped option 1', tap: 0 }, { tickets: ['POUR-21', 'POUR-30'], option: 'Cancel POUR-21', closes: 'cancelled' }],
    ['an option word about another ticket', cancel, { text: 'cancel it POUR-50' }, undefined],
    ['typed option with the id picks that id', { question: 'POUR-20 or POUR-21?', options: ['Release POUR-20', 'Release POUR-21'] }, { text: 'release POUR-21' }, { tickets: ['POUR-21'], option: 'Release POUR-21' }],
    ['typed option narrowed to the id named', { question: 'POUR-21 and POUR-22 are from outside. Add them?', options }, { text: 'Add to the queue POUR-21' }, { tickets: ['POUR-21'], option: 'Add to the queue' }],
  ];
  for (const [name, payload, message, expected] of cases) {
    const db = openDatabase(':memory:');
    const origins: TurnOrigin[] = [];
    const leon = { handle: async (_text: string, origin: TurnOrigin): Promise<string> => { origins.push(origin); return 'ok'; } };
    const route = createOwnerMessageRouter({ db, redactor, leon, notifier: { notify: async (): Promise<'sent'> => 'sent' }, holds: { tz: 'UTC', now: () => new Date(), lookupTicket: async () => 'exists' } });
    const eventId = appendEvent(db, redactor, { actor: 'leon', kind: 'ask', payload });
    if (message.stale === true) appendEvent(db, redactor, { actor: 'kevin', kind: 'message', payload: { text: 'something else' } });
    await route({ text: message.text, messageId: 1, ...(message.tap === undefined ? {} : { askTap: { eventId, optionIndex: message.tap } }) });
    const [origin] = origins;
    assert.deepEqual(origin?.kind === 'kevin_telegram' ? origin.answered : 'none', expected, name);
  }
});

test('BULLPEN-359: a forwarded /approve is someone else\'s words and never activates a standing rule', async () => {
  const { db, redactor, route } = setup();
  const proposed = proposeStandingDirective(db, redactor, 'Keep deps patched');
  await route({ text: `/approve ${proposed.id}`, messageId: 5, forwarded: true });
  assert.equal(getDirective(db, proposed.id)?.active, false);
});

test('BULLPEN-359: a forwarded "approve <ticket>" never reaches the ticket answer handler', async () => {
  const db = openDatabase(':memory:');
  const answered: string[] = [];
  const route = createOwnerMessageRouter({
    db,
    redactor: new Redactor(),
    leon: { handle: async (): Promise<string> => 'leon reply' },
    notifier: { notify: async (): Promise<'sent'> => 'sent' },
    holds: { tz: 'America/Toronto', now: () => new Date(), lookupTicket: async () => 'exists' },
    ticketAnswers: async (reply) => { answered.push(reply.text); return undefined; },
  });
  await route({ text: 'approve BULLPEN-62', messageId: 7, forwarded: true });
  assert.deepEqual(answered, []);
});

test('LEON-FORWARD-1: a forwarded message reaches Leon with a note that the words are someone else\'s, so he can read and discuss it', async () => {
  const { calls, notices, route } = setup();
  await route({ text: 'Can you ship the beta by Friday?', messageId: 7, forwarded: true });
  assert.equal(calls.length, 1);
  const [text] = calls[0] ?? [''];
  assert.ok(text.startsWith('Can you ship the beta by Friday?\n\n'), text);
  assert.match(text, /Kevin forwarded this message: the words are someone else's, not Kevin's own typed words\./);
  assert.deepEqual(notices, [{ kind: 'conversation_reply', text: 'leon reply' }]);
  await route({ text: 'hello', messageId: 8 });
  assert.equal(calls[1]?.[0], 'hello', 'a typed message carries no forwarded note');
});

test('LEON-REPLY-1: a typed message whose turn ends with no words still gets one readable reply, and none when Leon already spoke in the turn', async () => {
  type During = 'nothing' | 'leon asked' | 'leon asked, queue held it' | 'a job failed';
  const cases: [string, During, boolean][] = [
    ['', 'nothing', true], ['   ', 'nothing', true], ['\n\n', 'nothing', true], ['NO_REPLY', 'nothing', true],
    ['', 'leon asked', false], ['NO_REPLY', 'leon asked', false], ['', 'leon asked, queue held it', false], ['', 'a job failed', true],
  ];
  for (const [reply, during, expectsFallback] of cases) {
    const db = openDatabase(':memory:');
    const redactor = new Redactor();
    seedDirectiveZero(db);
    const sent: string[] = [];
    const queued = during === 'leon asked, queue held it';
    const notifier = createNotifier({ db, redactor, tz: 'UTC', now: () => new Date(queued ? '2026-12-03T03:00:00Z' : '2026-12-03T15:00:00Z'), decisionQueue: queued, send: async (text) => { sent.push(text); } });
    let leonNotices = 0;
    const leon = {
      handle: async (): Promise<string> => {
        if (during === 'a job failed') await notifier.notify({ kind: 'exception', ref: 'job-x', text: 'nightly job failed' });
        if (during.startsWith('leon asked')) {
          leonNotices += 1;
          await notifier.notify({ kind: 'question', text: 'Which project?' });
        }
        return reply;
      },
    };
    const route = createOwnerMessageRouter({ db, redactor, leon, notifier, leonNoticesIn: () => leonNotices, holds: { tz: 'UTC', now: () => new Date(), lookupTicket: async () => 'exists' } });
    await route({ text: 'status?', messageId: 3 });
    const label = `${JSON.stringify(reply)} ${during}`;
    assert.equal(sent.some((text) => /without writing a reply/.test(text)), expectsFallback, label);
    for (const text of sent) assert.ok(text.trim() !== '' && text !== 'NO_REPLY', label);
  }
});

test('LEON-REPLY-10: a heartbeat notice queued ahead of Kevin\'s message does not count as Leon speaking in Kevin\'s wordless turn', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  seedDirectiveZero(db);
  const sent: string[] = [];
  const notifier = createNotifier({ db, redactor, tz: 'UTC', now: () => new Date('2026-12-03T15:00:00Z'), send: async (text) => { sent.push(text); } });
  const turn = new TurnContext();
  const leonNotify = createLeonNotify(turn, (notice) => notifier.notify(notice));
  const leon = {
    handle: async (_text: string, origin: TurnOrigin): Promise<string> => {
      turn.begin({ kind: 'heartbeat' });
      await leonNotify.notify({ kind: 'question', text: 'Heartbeat: the nightly job is done.' });
      turn.end();
      turn.begin(origin);
      if (origin.kind === 'kevin_telegram' && origin.text === 'deploy?') await leonNotify.notify({ kind: 'question', text: 'Which project?' });
      turn.end();
      return '';
    },
  };
  const route = createOwnerMessageRouter({
    db, redactor, leon, notifier, leonNoticesIn: leonNotify.noticesIn,
    holds: { tz: 'UTC', now: () => new Date(), lookupTicket: async () => 'exists' },
  });
  const fallbacks = (): number => sent.filter((text) => /without writing a reply/.test(text)).length;
  await route({ text: 'status?', messageId: 3 });
  assert.equal(fallbacks(), 1, sent.join('\n---\n'));
  await route({ text: 'deploy?', messageId: 4 });
  assert.equal(fallbacks(), 1, 'a turn that asked Kevin something needs no fallback');
});

test('LEON-REPLY-11: a later wordless turn on the same message id (a second tap on one message) still gets the fallback', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  seedDirectiveZero(db);
  const sent: string[] = [];
  const notifier = createNotifier({ db, redactor, tz: 'UTC', now: () => new Date('2026-12-03T15:00:00Z'), send: async (text) => { sent.push(text); } });
  const turn = new TurnContext();
  const leonNotify = createLeonNotify(turn, (notice) => notifier.notify(notice));
  let calls = 0;
  const leon = {
    handle: async (_text: string, origin: TurnOrigin): Promise<string> => {
      calls += 1;
      turn.begin(origin);
      if (calls === 1) await leonNotify.notify({ kind: 'question', text: 'Next question?' });
      turn.end();
      return '';
    },
  };
  const route = createOwnerMessageRouter({ db, redactor, leon, notifier, leonNoticesIn: leonNotify.noticesIn, holds: { tz: 'UTC', now: () => new Date(), lookupTicket: async () => 'exists' } });
  const fallbacks = (): number => sent.filter((text) => /without writing a reply/.test(text)).length;
  await route({ text: 'answer one', messageId: 50 });
  await route({ text: 'answer two', messageId: 50 });
  assert.equal(fallbacks(), 1, sent.join('\n---\n'));
});

test('LEON-REPLY-12: a timed-out turn\'s tool that sends a notice during a later Kevin turn does not count as Leon answering that later message', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  seedDirectiveZero(db);
  const sent: string[] = [];
  const notifier = createNotifier({ db, redactor, tz: 'UTC', now: () => new Date('2026-12-03T15:00:00Z'), send: async (text) => { sent.push(text); } });
  const turn = new TurnContext();
  const leonNotify = createLeonNotify(turn, (notice) => notifier.notify(notice));
  let releaseLeftover = (): void => undefined;
  const leftoverGate = new Promise<void>((resolve) => { releaseLeftover = resolve; });
  const slowTool: SdkMcpToolDefinition = {
    name: 'notify_kevin',
    description: 'test tool',
    inputSchema: {},
    handler: async () => {
      await leftoverGate;
      await leonNotify.notify({ kind: 'question', text: 'Late result from the first message.' });
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  };
  let leftoverCall: Promise<unknown> = Promise.resolve();
  const leon = {
    handle: async (_text: string, origin: TurnOrigin): Promise<string> => {
      const generation = turn.begin(origin);
      const first = origin.kind === 'kevin_telegram' && origin.messageId === 60;
      if (first) {
        const [bound] = bindToolsToTurn([slowTool], turn, generation);
        assert.ok(bound);
        leftoverCall = bound.handler({}, {});
      } else {
        releaseLeftover();
        await leftoverCall;
      }
      turn.end();
      return '';
    },
  };
  const route = createOwnerMessageRouter({ db, redactor, leon, notifier, leonNoticesIn: leonNotify.noticesIn, holds: { tz: 'UTC', now: () => new Date(), lookupTicket: async () => 'exists' } });
  const fallbacks = (): number => sent.filter((text) => /without writing a reply/.test(text)).length;
  await route({ text: 'first', messageId: 60 });
  await route({ text: 'second', messageId: 61 });
  assert.ok(sent.some((text) => /Late result/.test(text)), sent.join('\n---\n'));
  assert.equal(fallbacks(), 2, sent.join('\n---\n'));
});

test('BULLPEN-376, BULLPEN-430: only /ship, /ship now or /ship confirm as Kevin typed it reaches the release job', async () => {
  const cases: Array<[string, Partial<OwnerMessage>, number]> = [
    ['typed /ship', {}, 1],
    ['a voice transcript', { voice: true }, 0],
    ['a forwarded message', { forwarded: true }, 0],
    ['a tapped button', { askTap: { eventId: 1, optionIndex: 0 } }, 0],
  ];
  const requests: Array<[string, ShipRequest]> = [
    ['/ship', { kind: 'after_runs' }], ['/ship now', { kind: 'urgent' }], ['/ship confirm run-a1b2c3d4-0000-4000-8000-000000000001 run-b2c3d4e5-0000-4000-8000-000000000002', { kind: 'confirm', runs: ['run-a1b2c3d4-0000-4000-8000-000000000001', 'run-b2c3d4e5-0000-4000-8000-000000000002'] }],
  ];
  const messages = requests.flatMap(([text, request]) => cases.map(([name, extra, expected]) => ({ text, extra, name: `${text}: ${name}`, wanted: expected === 1 ? [request] : [] })));
  for (const { text, extra, name, wanted } of messages) {
    const asked: ShipRequest[] = [];
    const { calls, route } = setup(async (request) => {
      asked.push(request);
    });
    await route({ text, messageId: 7, ...extra });
    assert.deepEqual(asked, wanted, name);
    if (wanted.length > 0) assert.deepEqual(calls, [], `${name}: never reaches Leon`);
  }
});

test('BULLPEN-376: /ship without a release job says so; a near miss gets the syntax', async () => {
  for (const [text, reply] of [['/ship', SHIP_UNAVAILABLE_REPLY], ['/ship now', SHIP_UNAVAILABLE_REPLY], ['/ship  now', SHIP_SYNTAX_REPLY], ['/ship now!', SHIP_SYNTAX_REPLY], ['/Ship now', SHIP_SYNTAX_REPLY], ['/ship confirm', SHIP_SYNTAX_REPLY], ['/ship confirm all', SHIP_SYNTAX_REPLY], ['/ship confirm run-a1b2c3d4-0000-4000-8000-000000000001, run-b2c3d4e5-0000-4000-8000-000000000002', SHIP_SYNTAX_REPLY]] as const) {
    const { calls, notices, route } = setup();
    await route({ text, messageId: 8 });
    assert.deepEqual(notices, [{ kind: 'command_reply', text: reply }], text);
    assert.deepEqual(calls, [], text);
  }
});

test('BULLPEN-265: only words Kevin types can promote a lesson, not a button Leon worded, a voice message or a forward', async () => {
  const { db, redactor, calls } = setup();
  const now = new Date('2026-12-10T12:00:00Z');
  const projects = [{ name: 'overpour' }, { name: 'bullpen' }];
  const events = projects.map(({ name }) => Number(db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, 'retro', 'retro', ?, 'T-1', '{}')").run(now.toISOString(), name).lastInsertRowid));
  await recordLessons({ db, redactor, projects, eventsRead: new Set(events), now }, [{ summary: 'Packages are missing', retro_events: events }]);
  const notices: Notice[] = [];
  const route = createOwnerMessageRouter({
    db, redactor, leon: { handle: async (text, origin) => { calls.push([text, origin]); return 'ok'; } }, notifier: { notify: async (notice) => { notices.push(notice); return 'sent'; } },
    holds: { tz: 'America/Toronto', now: () => now, lookupTicket: async () => 'exists' }, lessons: { projects, now: () => now },
  });
  const text = '/lesson 1 use Install first.';
  const untyped: Partial<OwnerMessage>[] = [{ askTap: { eventId: 9, optionIndex: 0 } }, { voice: true }, { forwarded: true }];
  for (const extra of untyped) await route({ text, messageId: 1, ...extra });
  assert.equal(calls.length, untyped.length);
  assert.deepEqual(lessonsFor(db, { name: 'overpour' }, now), []);
  await route({ text, messageId: 2 });
  assert.equal(calls.length, untyped.length);
  assert.match(notices.at(-1)?.text ?? '', /^Lesson 1 is in use/);
  assert.equal(lessonsFor(db, { name: 'overpour' }, now)[0]?.guidance, 'Install first.');
});
