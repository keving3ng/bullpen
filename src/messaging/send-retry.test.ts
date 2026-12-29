import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTelegram } from '../telegram.js';
import type { Telegram } from '../telegram.js';
import { createNotifier, MAX_ALERTS_PER_LOCAL_DAY, MAX_NOTICE_TRIES, MAX_PENDING_NOTICES, runPendingResend, TRIES_BEFORE_STEPPING_ASIDE } from './notifier.js';
import type { Notice } from './notifier.js';
import { KEG_UNREACHABLE } from './emergencies.js';
import { isSendFailure, SendFailure } from './send-failure.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import type { NewEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';

const TOKEN = '123456:SECRET-token';
const OWNER = 42;
const OK = (): Response => new Response(JSON.stringify({ ok: true, result: {} }));
const DOWN = (): Response => new Response('bad gateway', { status: 502 });

function fakeTelegram(delays: number[] = [0, 0, 0]) {
  const state = { down: false, attempts: 0, delivered: [] as string[], failNext: [] as (() => Response | Error)[] };
  const events: NewEvent[] = [];
  const fetchFn = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    state.attempts += 1;
    const scripted = state.failNext.shift();
    if (scripted !== undefined) {
      const result = scripted();
      if (result instanceof Error) throw result;
      if (!result.ok) return result;
    } else if (state.down) {
      return DOWN();
    }
    state.delivered.push(String((JSON.parse(String(init?.body)) as { text: string }).text));
    return OK();
  }) as typeof fetch;
  const telegram = createTelegram({ token: TOKEN, ownerId: OWNER, fetch: fetchFn, onMessage: async () => {}, log: (e) => events.push(e), sendRetryDelaysMs: delays });
  return { telegram, state, events };
}

function notifierOver(telegram: Telegram) {
  const db = openDatabase(':memory:');
  const notifier = createNotifier({
    db,
    redactor: new Redactor(),
    tz: 'America/Toronto',
    now: () => new Date('2026-12-02T15:00:00Z'),
    send: (text, opts) => telegram.send(text, { silent: opts.silent, layout: opts.layout === true, noRetry: opts.noRetry === true, ...(opts.skipChunks === undefined ? {} : { skipChunks: opts.skipChunks }), ...(opts.buttons === undefined ? {} : { buttons: opts.buttons }) }),
  });
  return { db, notifier };
}

test('a sendMessage that fails twice is retried with backoff and delivered once', async () => {
  const t = fakeTelegram();
  t.state.failNext.push(DOWN, () => new TypeError('fetch failed'));
  await t.telegram.send('hello');
  assert.equal(t.state.attempts, 3);
  assert.deepEqual(t.state.delivered, ['hello']);
  const retries = t.events.filter((e) => e.kind === 'error').map((e) => String(e.payload['message']));
  assert.deepEqual(retries, ['sendMessage failed: HTTP 502; retry 1 of 3 in 0 ms', 'sendMessage failed: TypeError; retry 2 of 3 in 0 ms']);
  assert.ok(retries.every((m) => !m.includes('SECRET')));
});

test('BULLPEN-348: a send that times out is sent again, even though Telegram may have delivered it, so it is never lost', async () => {
  const t = fakeTelegram();
  t.state.failNext.push(() => {
    t.state.delivered.push('approve?');
    return new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  });
  await t.telegram.send('approve?');
  assert.deepEqual(t.state.delivered, ['approve?', 'approve?']);
});

test('a 400 is never retried; exhausted retries throw a retryable SendFailure', async () => {
  const t = fakeTelegram();
  t.state.failNext.push(() => new Response('bad', { status: 400 }));
  await assert.rejects(t.telegram.send('x'), (e: unknown) => isSendFailure(e) && !e.retryable && e.message === 'sendMessage failed: HTTP 400');
  assert.equal(t.state.attempts, 1);
  t.state.down = true;
  await assert.rejects(t.telegram.send('y'), (e: unknown) => isSendFailure(e) && e.retryable && e.deliveredChunks === 0 && !e.message.includes('SECRET'));
  assert.equal(t.state.attempts, 1 + 4);
});

test('a 429 waits for retry_after; one longer than 30 s fails at once (still retryable)', async () => {
  const t = fakeTelegram([0]);
  const tooMany = (seconds: number) => (): Response => new Response(JSON.stringify({ ok: false, parameters: { retry_after: seconds } }), { status: 429 });
  t.state.failNext.push(tooMany(0.01));
  await t.telegram.send('a');
  assert.deepEqual(t.state.delivered, ['a']);
  assert.match(String(t.events[0]?.payload['message']), /HTTP 429; retry 1 of 1 in 10 ms/);
  t.state.failNext.push(tooMany(60));
  await assert.rejects(t.telegram.send('b'), (e: unknown) => isSendFailure(e) && e.retryable);
  assert.equal(t.state.attempts, 3);
});

test('a partly delivered message reports its delivered bubbles and a resend skips them', async () => {
  const t = fakeTelegram([]);
  const long = `${'a'.repeat(4000)}\n${'b'.repeat(4000)}`;
  t.state.failNext.push(() => OK(), DOWN);
  let failure: SendFailure | undefined;
  await t.telegram.send(long).catch((e: unknown) => { failure = e as SendFailure; });
  assert.equal(failure?.deliveredChunks, 1);
  await t.telegram.send(long, { skipChunks: 1 });
  assert.deepEqual(t.state.delivered, ['a'.repeat(4000), 'b'.repeat(4000)]);
});

test('acceptance: a reply Telegram refuses is kept, then delivered once when Telegram recovers, with no duplicate', async () => {
  const t = fakeTelegram();
  const { db, notifier } = notifierOver(t.telegram);
  t.state.down = true;
  assert.equal(await notifier.notify({ kind: 'conversation_reply', text: 'Adding the projects now.' }), 'queued');
  assert.equal(await notifier.notify({ kind: 'command_reply', text: 'second' }), 'queued');
  assert.equal(await notifier.resendPending(), 2);
  assert.deepEqual(t.state.delivered, []);
  const stored = db.prepare('SELECT kind, sent, pending_send IS NOT NULL AS pending FROM notices ORDER BY id').all();
  assert.deepEqual(stored.map((r) => [r['kind'], r['sent'], r['pending']]), [['conversation_reply', 0, 1], ['command_reply', 0, 1]]);

  t.state.down = false;
  assert.equal(await notifier.resendPending(), 0);
  assert.deepEqual(t.state.delivered, ['Adding the projects now.', 'second']);
  assert.equal(await notifier.resendPending(), 0);
  assert.equal(await notifier.notify({ kind: 'command_reply', text: 'third' }), 'sent');
  assert.deepEqual(t.state.delivered, ['Adding the projects now.', 'second', 'third']);
  const after = db.prepare('SELECT sent, pending_send FROM notices ORDER BY id').all();
  assert.deepEqual(after.map((r) => [r['sent'], r['pending_send']]), [[1, null], [1, null], [1, null]]);
  const results = listEvents(db, 0, 1000).filter((e) => e.kind === 'notice').map((e) => (e.payload as Record<string, unknown>)['result']);
  assert.deepEqual(results, ['queued', 'queued', 'sent', 'sent', 'sent']);
});

test('a new notice first flushes the queue once Telegram is back', async () => {
  const t = fakeTelegram();
  const { notifier } = notifierOver(t.telegram);
  t.state.down = true;
  await notifier.notify({ kind: 'conversation_reply', text: 'lost reply' });
  t.state.down = false;
  assert.equal(await notifier.notify({ kind: 'conversation_reply', text: 'next reply' }), 'sent');
  assert.deepEqual(t.state.delivered, ['lost reply', 'next reply']);
});

test('a permanent failure on resend drops that notice and records an error; buttons survive the queue', async () => {
  const t = fakeTelegram();
  const { db, notifier } = notifierOver(t.telegram);
  t.state.down = true;
  await notifier.notify({ kind: 'conversation_reply', text: 'bad' });
  await notifier.notify({ kind: 'approval_request', text: 'approve?', buttons: [{ label: 'Yes', data: 'y:1' }] });
  t.state.down = false;
  t.state.failNext.push(() => new Response('bad', { status: 400 }));
  assert.equal(await notifier.resendPending(), 0);
  assert.deepEqual(t.state.delivered, ['approve?']);
  const errors = listEvents(db, 0, 1000).filter((e) => e.kind === 'error').map((e) => (e.payload as Record<string, unknown>)['stage']);
  assert.deepEqual(errors, ['notice_resend']);
});

test('a notice with secret stored text is never queued: the failure throws as before', async () => {
  const t = fakeTelegram();
  const { db, notifier } = notifierOver(t.telegram);
  t.state.down = true;
  await assert.rejects(notifier.notify({ kind: 'command_reply', text: 'link with secret', storedText: 'link (redacted)' }), (e: unknown) => isSendFailure(e));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notices').get()?.['n'], 0);
});

test('runPendingResend resends on its interval and stops on abort', async () => {
  const t = fakeTelegram();
  const { notifier } = notifierOver(t.telegram);
  t.state.down = true;
  await notifier.notify({ kind: 'conversation_reply', text: 'later' });
  t.state.down = false;
  const controller = new AbortController();
  const loop = runPendingResend(notifier, controller.signal, () => {}, 1);
  while (t.state.delivered.length === 0) await new Promise((resolve) => setTimeout(resolve, 2));
  controller.abort();
  await loop;
  assert.deepEqual(t.state.delivered, ['later']);
});

test('the queue is capped even when the new notice would only wait behind older ones', async () => {
  const t = fakeTelegram([]);
  const { db, notifier } = notifierOver(t.telegram);
  t.state.down = true;
  for (let i = 0; i < MAX_PENDING_NOTICES; i += 1) assert.equal(await notifier.notify({ kind: 'command_reply', text: `n${i}` }), 'queued');
  await assert.rejects(notifier.notify({ kind: 'command_reply', text: 'one too many' }), /already wait for Telegram/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notices WHERE pending_send IS NOT NULL').get()?.['n'], MAX_PENDING_NOTICES);
});

test('queued capped notices respect the daily cap when resent: the excess is held for the brief', async () => {
  const t = fakeTelegram([]);
  const { db, notifier } = notifierOver(t.telegram);
  t.state.down = true;
  const total = MAX_ALERTS_PER_LOCAL_DAY + 2;
  for (let i = 0; i < total; i += 1) assert.equal(await notifier.notify({ kind: 'exception', ref: `r${i}`, text: `broke ${i}` }), 'queued');
  t.state.down = false;
  assert.equal(await notifier.resendPending(), 0);
  assert.equal(t.state.delivered.length, MAX_ALERTS_PER_LOCAL_DAY);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notices WHERE held = 1').get()?.['n'], 2);
  assert.deepEqual(notifier.takeHeld().notices.map((n) => n.text), [`broke ${total - 2}`, `broke ${total - 1}`]);
});

test('resends are one try without backoff, so a new notice waits one try behind the queue', async () => {
  const t = fakeTelegram();
  const { notifier } = notifierOver(t.telegram);
  t.state.down = true;
  await notifier.notify({ kind: 'conversation_reply', text: 'first' });
  assert.equal(t.state.attempts, 4);
  await notifier.notify({ kind: 'conversation_reply', text: 'second' });
  assert.equal(t.state.attempts, 5);
  await notifier.resendPending();
  assert.equal(t.state.attempts, 6);
});

test('a notice dropped on a permanent resend failure leaves no row, so its ref dedupes nothing later', async () => {
  const t = fakeTelegram();
  const { db, notifier } = notifierOver(t.telegram);
  t.state.down = true;
  await notifier.notify({ kind: 'exception', ref: 'disk', text: 'disk full' });
  t.state.down = false;
  t.state.failNext.push(() => new Response('bad', { status: 400 }));
  await notifier.resendPending();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notices').get()?.['n'], 0);
  assert.equal(await notifier.notify({ kind: 'exception', ref: 'disk', text: 'disk full' }), 'sent');
  assert.deepEqual(t.state.delivered, ['disk full']);
});

test('LEON-REPLY-7: when the note for a refused part cannot reach Telegram yet, the send stays retryable and a resend delivers the note and the rest', async () => {
  const t = fakeTelegram([]);
  const long = `${'a'.repeat(4000)}\n${'b'.repeat(4000)}\n${'c'.repeat(4000)}`;
  const REFUSED = (): Response => new Response('bad', { status: 400 });
  t.state.failNext.push(() => OK(), REFUSED, DOWN);
  let failure: SendFailure | undefined;
  await t.telegram.send(long).catch((e: unknown) => { failure = e as SendFailure; });
  assert.equal(failure?.retryable, true);
  assert.equal(failure?.deliveredChunks, 1);
  t.state.failNext.push(REFUSED);
  await t.telegram.send(long, { skipChunks: 1 });
  assert.deepEqual(t.state.delivered.map((text) => text.slice(0, 1)), ['a', '(', 'c']);
});

function poisonedNotifier(decisionQueue: boolean) {
  const db = openDatabase(':memory:');
  const delivered: string[] = [];
  let isDown = false;
  let nowMs = Date.parse('2026-12-02T15:00:00Z');
  const notifier = createNotifier({
    db, redactor: new Redactor(), tz: 'America/Toronto', now: () => new Date(nowMs), decisionQueue,
    send: async (text) => {
      if (isDown || text.startsWith('poison')) throw new SendFailure('sendMessage failed: HTTP 500', true, 0);
      delivered.push(text);
      return [delivered.length];
    },
  });
  const setTries = (text: string, tries: number): void => {
    const id = Number(db.prepare('SELECT id FROM notices WHERE text = ?').get(text)?.['id']);
    db.prepare(`INSERT INTO retry_counts (key, tries, first_failed_at) VALUES (?, ?, '2026-12-02T15:00:00.000Z')
      ON CONFLICT(key) DO UPDATE SET tries = excluded.tries`).run(`notice:${id}`, tries);
  };
  return { db, delivered, notifier, setTries, setDown: (down: boolean) => { isDown = down; }, advance: (ms: number) => { nowMs += ms; } };
}

test('BULLPEN-763: a notice Telegram keeps refusing is given up at the limit and Kevin is told once, in the log or the next brief', async () => {
  for (const decisionQueue of [true, false]) {
    const t = poisonedNotifier(decisionQueue);
    const told = (): string[] => decisionQueue
      ? t.db.prepare("SELECT text FROM decision_queue WHERE kind = 'exception' AND state = 'logged'").all().map((row) => String(row['text']))
      : [];
    assert.equal(await t.notifier.notify({ kind: 'conversation_reply', text: 'poison' }), 'queued');
    t.setTries('poison', MAX_NOTICE_TRIES - 2);
    assert.equal(await t.notifier.resendPending(), 1);
    assert.deepEqual(told(), [], 'one try left');
    assert.equal(await t.notifier.resendPending(), 1);
    assert.equal(await t.notifier.resendPending(), 0);
    assert.deepEqual(told(), decisionQueue ? ['Telegram kept refusing a message, so I stopped sending it: poison'] : [], `queue ${decisionQueue}`);
    assert.deepEqual(t.delivered, ['Telegram kept refusing a message, so I stopped sending it:\n- poison'], `message ${decisionQueue}`);
  }
});

const DAY_AND_AN_HOUR_MS = 25 * 60 * 60 * 1000;

function pendingTexts(t: ReturnType<typeof poisonedNotifier>): string[] {
  return t.db.prepare('SELECT text FROM notices WHERE pending_send IS NOT NULL ORDER BY id').all().map((row) => String(row['text']));
}

test('BULLPEN-776: a day with Bullpen stopped or few tries made gives up nothing, because the day limit also needs real tries', async () => {
  const t = poisonedNotifier(true);
  t.setDown(true);
  assert.equal(await t.notifier.notify({ kind: 'conversation_reply', text: 'reply before the stop' }), 'queued');
  await t.notifier.resendPending();
  t.advance(DAY_AND_AN_HOUR_MS);
  await t.notifier.resendPending();
  await t.notifier.resendPending();
  assert.deepEqual(pendingTexts(t), ['reply before the stop']);
  t.setDown(false);
  await t.notifier.resendPending();
  assert.deepEqual(t.delivered, ['reply before the stop']);
});

test('BULLPEN-776: approvals, questions and emergencies are never given up, and Kevin gets one message about the rest once Telegram answers again', async () => {
  const t = poisonedNotifier(false);
  t.setDown(true);
  const kept: Notice[] = [
    { kind: 'approval_request', ref: 'approval:1', text: 'approve the release', bypassQueue: 'urgent' },
    { kind: 'exception', ref: KEG_UNREACHABLE, text: 'the healer gave up' },
  ];
  for (const text of ['reply one', 'reply two']) assert.equal(await t.notifier.notify({ kind: 'conversation_reply', text }), 'queued');
  for (const notice of kept) assert.equal(await t.notifier.notify(notice), 'queued');
  for (const text of ['reply one', 'reply two', 'approve the release', 'the healer gave up']) t.setTries(text, MAX_NOTICE_TRIES - 1);
  t.advance(DAY_AND_AN_HOUR_MS);
  await t.notifier.resendPending();
  await t.notifier.resendPending();
  await t.notifier.resendPending();
  assert.deepEqual(pendingTexts(t), ['approve the release', 'the healer gave up', 'Telegram kept refusing a message, so I stopped sending it:\n- reply one\n- reply two']);
  t.setDown(false);
  await t.notifier.resendPending();
  assert.deepEqual(t.delivered, ['approve the release', 'the healer gave up', 'Telegram kept refusing a message, so I stopped sending it:\n- reply one\n- reply two']);
  assert.deepEqual(pendingTexts(t), []);
});

test('BULLPEN-776: a reply given up in the same pass that sends the waiting message is still named in it', async () => {
  const t = poisonedNotifier(false);
  t.setDown(true);
  for (const text of ['poison two', 'reply one']) assert.equal(await t.notifier.notify({ kind: 'conversation_reply', text }), 'queued');
  t.setTries('poison two', TRIES_BEFORE_STEPPING_ASIDE);
  t.setTries('reply one', MAX_NOTICE_TRIES - 1);
  await t.notifier.resendPending();
  t.setTries('poison two', MAX_NOTICE_TRIES - 1);
  t.setDown(false);
  await t.notifier.resendPending();
  assert.deepEqual(t.delivered, ['Telegram kept refusing a message, so I stopped sending it:\n- reply one\n- poison two']);
});

test('BULLPEN-776: three notices that keep failing at the front do not stop the fourth from arriving', async () => {
  const t = poisonedNotifier(false);
  t.setDown(true);
  const stuck = ['poison 1', 'poison 2', 'poison 3'];
  for (const text of [...stuck, 'fourth']) await t.notifier.notify({ kind: 'conversation_reply', text });
  t.setDown(false);
  for (const text of stuck) t.setTries(text, TRIES_BEFORE_STEPPING_ASIDE);
  await t.notifier.resendPending();
  assert.deepEqual(t.delivered, ['fourth']);
});

test('BULLPEN-776: a pass tries at most three stuck notices, the least tried first, and still delivers the fresh ones behind them', async () => {
  const t = poisonedNotifier(false);
  t.setDown(true);
  const stuck = ['poison 1', 'poison 2', 'poison 3', 'poison 4', 'poison 5'];
  for (const text of [...stuck, 'fresh']) await t.notifier.notify({ kind: 'conversation_reply', text });
  t.setDown(false);
  for (const text of stuck) t.setTries(text, TRIES_BEFORE_STEPPING_ASIDE);
  const triesOf = (): number[] => t.db.prepare('SELECT tries FROM retry_counts ORDER BY key').all().map((row) => Number(row['tries']));
  await t.notifier.resendPending();
  assert.deepEqual(t.delivered, ['fresh']);
  assert.deepEqual(triesOf(), [6, 6, 6, 5, 5], 'three tried');
  await t.notifier.resendPending();
  assert.deepEqual(triesOf(), [7, 6, 6, 6, 6], 'the two left out go first next time');
});

test('BULLPEN-776: a notice with no text that keeps failing does not stop the pass', async () => {
  const db = openDatabase(':memory:');
  const delivered: string[] = [];
  let isDown = true;
  const notifier = createNotifier({
    db, redactor: new Redactor(), tz: 'America/Toronto', now: () => new Date('2026-12-02T15:00:00Z'),
    send: async (text) => {
      if (isDown || text.trim() === '') throw new SendFailure('sendMessage failed: HTTP 500', true, 0);
      delivered.push(text);
      return [delivered.length];
    },
  });
  assert.equal(await notifier.notify({ kind: 'conversation_reply', text: 'seed' }), 'queued');
  isDown = false;
  db.prepare("INSERT INTO notices (ts, kind, ref, text, sent, held, pending_send) SELECT ts, kind, ref, 'behind', 0, 0, pending_send FROM notices").run();
  db.prepare("UPDATE notices SET text = ' ' WHERE text = 'seed'").run();
  db.prepare("INSERT INTO retry_counts (key, tries, first_failed_at) SELECT 'notice:' || id, 5, '2026-12-02T15:00:00.000Z' FROM notices WHERE text = ' '").run();
  await notifier.resendPending();
  assert.deepEqual(delivered, ['behind']);
});

test('BULLPEN-763: a notice that keeps failing steps aside, so the ones behind it and new ones still arrive', async () => {
  const t = poisonedNotifier(false);
  t.setDown(true);
  for (const text of ['poison', 'behind']) await t.notifier.notify({ kind: 'conversation_reply', text });
  t.setDown(false);
  t.setTries('poison', 0);
  for (let pass = 1; pass < TRIES_BEFORE_STEPPING_ASIDE; pass += 1) await t.notifier.resendPending();
  assert.deepEqual(t.delivered, [], 'a short outage keeps the order');
  await t.notifier.resendPending();
  assert.deepEqual(t.delivered, ['behind']);
  assert.equal(await t.notifier.notify({ kind: 'conversation_reply', text: 'new' }), 'sent');
  assert.deepEqual(t.delivered, ['behind', 'new']);
});
