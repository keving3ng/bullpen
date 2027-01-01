import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCheckFiled } from '../check-filing.js';
import { createLeonNotify } from '../leon/turn-notices.js';
import { TurnContext } from '../leon/turn-context.js';
import { LOG_KINDS } from './decision-queue.js';
import { DATA_DISK_FULL, EMERGENCY_REFS, KEG_UNREACHABLE } from './emergencies.js';
import { MESSAGE_IDS, MESSAGES } from './message-catalog.js';
import { createNotifier, deliverTurnReply, MAX_ALERTS_PER_LOCAL_DAY, withTicketHeading } from './notifier.js';
import { SendFailure } from './send-failure.js';
import type { Notice, NotifierDeps, SendOptions } from './notifier.js';
import type { CreateTicketInput, WorkbenchTicket, TicketState } from '../clients/workbench.js';
import type { TurnOrigin } from '../leon/turn-context.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { Healer } from '../healing/healer.js';

const TZ = 'America/Toronto';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DAYTIME = new Date('2026-12-02T15:00:00Z');
const LATE_EVENING = new Date('2026-12-03T04:30:00Z');

interface Sent {
  text: string;
  silent: boolean;
}

function setup(start: Date = DAYTIME) {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const sent: Sent[] = [];
  let now = start;
  let sendFails = false;
  const notifier = createNotifier({
    db,
    redactor,
    tz: TZ,
    now: () => now,
    send: async (text, opts) => {
      if (sendFails) throw new Error('sendMessage failed: HTTP 502');
      sent.push({ text, silent: opts.silent });
    },
  });
  return {
    db, redactor, sent, notifier,
    setNow: (at: Date) => {
      now = at;
    },
    setSendFails: (fails: boolean) => {
      sendFails = fails;
    },
  };
}

const exception = (ref: string): Notice => ({ kind: 'exception', ref, text: `run for ${ref} failed` });

test('system reply never reaches telegram', async () => {
  const t = setup();
  const origins: TurnOrigin[] = [
    { kind: 'heartbeat' },
    { kind: 'system' },
    { kind: 'job', jobId: 1, directiveId: 4 },
  ];
  for (const origin of origins) await deliverTurnReply(t.notifier, origin, 'Everything is quiet.', false);
  assert.deepEqual(t.sent, []);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM notices').get()?.['n'], 0);

  await deliverTurnReply(t.notifier, { kind: 'kevin_telegram', messageId: 9, text: 'hi' }, 'Hello Kevin', false);
  assert.deepEqual(t.sent, [{ text: 'Hello Kevin', silent: false }]);
  assert.equal(t.db.prepare('SELECT kind FROM notices').get()?.['kind'], 'conversation_reply');
});

test('BULLPEN-183: Leon\'s NO_REPLY after a tap sends nothing; typed text always gets its reply', async () => {
  const cases: [TurnOrigin, string, number][] = [
    [{ kind: 'kevin_telegram', messageId: 9, text: 'Kevin tapped', tapped: true }, 'NO_REPLY', 0],
    [{ kind: 'kevin_telegram', messageId: 9, text: 'Kevin tapped', tapped: true }, ' NO_REPLY.\n', 0],
    [{ kind: 'kevin_telegram', messageId: 9, text: 'Kevin tapped', tapped: true }, 'Started the build.', 1],
    [{ kind: 'kevin_telegram', messageId: 9, text: 'ok' }, 'NO_REPLY', 1],
  ];
  for (const [origin, reply, expected] of cases) {
    const t = setup();
    await deliverTurnReply(t.notifier, origin, reply, false);
    assert.equal(t.sent.length, expected, JSON.stringify([origin, reply]));
  }
});

test('a log notice with stored text is never queued with the text that was sent', async () => {
  const t = queueSetup(DAYTIME);
  await t.notifier.notify({ kind: 'exception', ref: 'exception:stored-text', text: 'login link https://example.test/login?token=abc', storedText: '[link sent]' });
  const queued = t.db.prepare('SELECT text FROM decision_queue').all().map((row) => String(row['text']));
  assert.ok(!queued.some((text) => text.includes('token=abc')));
});

test('exception deduped within 24h', async () => {
  const t = setup();
  assert.equal(await t.notifier.notify(exception('POUR-1')), 'sent');
  t.setNow(new Date(DAYTIME.getTime() + 23 * HOUR_MS));
  assert.equal(await t.notifier.notify(exception('POUR-1')), 'deduped');
  assert.equal(await t.notifier.notify(exception('POUR-2')), 'sent');
  assert.equal(t.sent.length, 2);
  t.setNow(new Date(DAYTIME.getTime() + 25 * HOUR_MS));
  assert.equal(await t.notifier.notify(exception('POUR-1')), 'sent');
  assert.equal(t.sent.length, 3);
});

test('BULLPEN-53: one notice per category and tickets (or cause) in the dedupe window, whatever the wording, order or ref', async () => {
  const t = setup();
  const about = (text: string, ref: string, extra: Partial<Notice>): Notice => ({ kind: 'exception', text, ref, ...extra });
  const cases: [Notice, string][] = [
    [about('The pour timer is stuck', 'stuck-1', { about: { tickets: ['POUR-7', 'POUR-3'] } }), 'sent'],
    [about('Pour timer still stuck, please look', 'stuck-2', { about: { tickets: ['pour-3', 'POUR-7', 'POUR-7'] } }), 'deduped'],
    [about('Pour timer still stuck', 'stuck-3', { kind: 'rule_fired', about: { tickets: ['POUR-3', 'POUR-7'] } }), 'sent'],
    [about('Only one of them is stuck', 'stuck-4', { about: { tickets: ['POUR-7'] } }), 'sent'],
    [about('Instagram is down', 'ig-1', { about: { cause: 'service_down', subject: 'Instagram' } }), 'sent'],
    [about('Instagram still down', 'ig-2', { about: { cause: 'service_down', subject: 'instagram', tickets: ['POUR-1'] } }), 'deduped'],
    [about('The dispatch cap was hit', 'cap-1', { about: { cause: 'dispatch_cap', tickets: ['POUR-1'] } }), 'sent'],
    [about('The dispatch cap was hit again', 'cap-2', { about: { cause: 'dispatch_cap', tickets: ['POUR-2'] } }), 'deduped'],
  ];
  for (const [notice, expected] of cases) assert.equal(await t.notifier.notify(notice), expected, notice.text);
  t.setNow(new Date(DAYTIME.getTime() + 25 * HOUR_MS));
  assert.equal(await t.notifier.notify(about('Instagram down again', 'ig-3', { about: { cause: 'service_down', subject: 'instagram' } })), 'sent', 'a new window');
});

test('7th exception of the day held, returned by takeHeld', async () => {
  const t = setup();
  for (let i = 1; i <= MAX_ALERTS_PER_LOCAL_DAY; i += 1) assert.equal(await t.notifier.notify(exception(`T-${i}`)), 'sent');
  assert.equal(await t.notifier.notify(exception('T-7')), 'held');
  assert.equal(t.sent.length, 6);
  const held = t.notifier.takeHeld();
  assert.deepEqual(held.notices, [{ kind: 'exception', ref: 'T-7', text: 'run for T-7 failed' }]);
  assert.equal(t.notifier.takeHeld().notices.length, 1);
  held.clear();
  assert.deepEqual(t.notifier.takeHeld().notices, []);
  assert.equal(await t.notifier.notify(exception('T-7')), 'deduped');
  assert.equal(await t.notifier.notify({ kind: 'rule_fired', ref: '3:T-8', text: 'rule' }), 'held');
  t.setNow(new Date(DAYTIME.getTime() + DAY_MS));
  assert.equal(await t.notifier.notify(exception('T-9')), 'sent');
});

test('the daily cap counts the local day, not the UTC day', async () => {
  const t = setup(new Date('2026-12-02T15:00:00Z'));
  for (let i = 1; i <= MAX_ALERTS_PER_LOCAL_DAY; i += 1) await t.notifier.notify(exception(`T-${i}`));
  t.setNow(new Date('2026-12-03T02:00:00Z'));
  assert.equal(await t.notifier.notify(exception('T-7')), 'held');
});

test('23:30 send is silent', async () => {
  const t = setup(LATE_EVENING);
  await t.notifier.notify({ kind: 'conversation_reply', text: 'late reply' });
  await t.notifier.notify({ kind: 'question', text: 'late question' });
  t.setNow(DAYTIME);
  await t.notifier.notify({ kind: 'question', text: 'day question' });
  assert.deepEqual(t.sent.map((s) => s.silent), [true, true, false]);
  t.setNow(new Date('2026-12-03T12:00:00Z'));
  await t.notifier.notify({ kind: 'brief', text: '07:00 brief' });
  assert.equal(t.sent[3]?.silent, false);
});

test('rule_fired sent once per ticket, never for #0', async () => {
  const t = setup();
  const fired = (ref: string): Notice => ({ kind: 'rule_fired', ref, text: `Standing rule started ${ref}` });
  assert.equal(await t.notifier.notify(fired('3:POUR-1')), 'sent');
  t.setNow(new Date(DAYTIME.getTime() + 90 * DAY_MS));
  assert.equal(await t.notifier.notify(fired('3:POUR-1')), 'deduped');
  assert.equal(await t.notifier.notify(fired('3:POUR-2')), 'sent');
  assert.equal(await t.notifier.notify(fired('4:POUR-1')), 'sent');
  assert.equal(t.sent.length, 3);
});

test('other kinds are never deduped or capped', async () => {
  const t = setup();
  for (let i = 0; i < 8; i += 1) assert.equal(await t.notifier.notify({ kind: 'question', ref: 'same', text: 'q' }), 'sent');
  assert.equal(t.sent.length, 8);
});

test('text is redacted before it is sent or stored, and a failed send can be retried', async () => {
  const t = setup();
  t.redactor.register('super-secret-value');
  t.setSendFails(true);
  await assert.rejects(t.notifier.notify(exception('POUR-1')), /HTTP 502/);
  t.setSendFails(false);
  assert.equal(await t.notifier.notify({ kind: 'exception', ref: 'POUR-1', text: 'token super-secret-value leaked' }), 'sent');
  assert.equal(t.sent[0]?.text, 'token [redacted] leaked');
  assert.equal(t.db.prepare('SELECT text FROM notices').get()?.['text'], 'token [redacted] leaked');
});

test('every outcome logs a notice event', async () => {
  const t = setup();
  await t.notifier.notify(exception('POUR-1'));
  await t.notifier.notify(exception('POUR-1'));
  const notices = listEvents(t.db, 0, 50).filter((e) => e.kind === 'notice').map((e) => e.payload);
  assert.deepEqual(notices.map((p) => p['result']), ['sent', 'deduped']);
  assert.equal(notices[0]?.['kind'], 'exception');
  assert.equal(notices[0]?.['ref'], 'POUR-1');
});

test('a ref-less exception dedupes on its text', async () => {
  const t = setup();
  assert.equal(await t.notifier.notify({ kind: 'exception', text: 'disk full' }), 'sent');
  assert.equal(await t.notifier.notify({ kind: 'exception', text: 'disk full' }), 'deduped');
});

test('phone layout only for Leon-written kinds; button labels are redacted', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  redactor.register('sk-ant-oat-SECRETVALUE');
  const calls: { text: string; opts: SendOptions }[] = [];
  const notifier = createNotifier({ db, redactor, tz: TZ, now: () => DAYTIME, send: async (text, opts) => { calls.push({ text, opts }); } });
  await notifier.notify({ kind: 'question', text: 'Which?', buttons: [{ label: 'Use sk-ant-oat-SECRETVALUE', data: 'ask:1:0' }, { label: 'Hold', data: 'ask:1:1' }] });
  await notifier.notify({ kind: 'approval_request', text: 'Approve rule #5?' });
  await notifier.notify({ kind: 'command_reply', text: 'ok' });
  await notifier.notify({ kind: 'exception', ref: 'x', text: 'broke' });
  assert.deepEqual(calls.map((call) => call.opts.layout), [true, false, false, true]);
  assert.doesNotMatch(JSON.stringify(calls[0]?.opts.buttons), /SECRETVALUE/);
  assert.equal(calls[0]?.opts.buttons?.[1]?.data, 'ask:1:1');
});

test('BULLPEN-79: no notice kind or button label reaches Telegram with a file path, file name or commit hash', async () => {
  const db = openDatabase(':memory:');
  const calls: { text: string; opts: SendOptions }[] = [];
  const notifier = createNotifier({ db, redactor: new Redactor(), tz: TZ, now: () => DAYTIME, send: async (text, opts) => { calls.push({ text, opts }); } });
  const kinds: Notice['kind'][] = ['conversation_reply', 'command_reply', 'brief', 'digest', 'exception', 'rule_fired', 'question', 'approval_request', 'job_report'];
  const text = 'Blocked: tests fail in src/coordinator/supervisor.ts.\nReviewer: README.md and startup-context-audit.md (d3ff2f6..6d17680) at 771276d.';
  for (const kind of kinds) {
    await notifier.notify({ kind, ref: kind, text, buttons: [{ label: 'Revert 771276d in src/app.ts', data: 'ask:1:0' }] });
  }
  const stored = db.prepare('SELECT text FROM notices').all().map((row) => String(row['text']));
  const shown = [...calls.flatMap((call) => [call.text, ...(call.opts.buttons ?? []).map((button) => button.label)]), ...stored];
  assert.equal(calls.length, kinds.length);
  for (const message of shown) {
    assert.doesNotMatch(message, /\w\/\w|\.(?:ts|md)\b|\b[0-9a-f]{7,}\b/, message);
  }
  assert.match(calls[0]?.text ?? '', /tests fail in a file\.\nReviewer: 2 files\.$/);
  await notifier.notify({ kind: 'question', text: 'Which?', buttons: [{ label: 'Revert 771276d', data: 'ask:2:0' }, { label: 'Revert abc1234', data: 'ask:2:1' }, { label: '771276d', data: 'ask:2:2' }] });
  assert.deepEqual(calls.at(-1)?.opts.buttons?.map((button) => button.label), ['Revert (option 1)', 'Revert (option 2)', 'Option 3']);
});

test('BULLPEN-100: editByRef edits a sent one-bubble message once and drops its buttons; one Kevin tapped or older than 48 h is left alone', async () => {
  const db = openDatabase(':memory:');
  let now = DAYTIME;
  let ids: number[] = [];
  const edits: [number, string][] = [];
  const notifier = createNotifier({
    db, redactor: new Redactor(), tz: TZ, now: () => now,
    send: async () => ids,
    edit: async (messageId, text) => {
      if (messageId === 13) throw new Error('editMessageText failed: HTTP 400');
      edits.push([messageId, text]);
    },
  });
  const question = (ref: string, messageIds: number[]): Promise<unknown> => {
    ids = messageIds;
    return notifier.notify({ kind: 'question', ref, text: 'POUR-1: Ship it?', buttons: [{ label: 'Yes', data: 'ask:1:0' }] });
  };
  await question('fresh', [10]);
  await question('tapped', [11]);
  await question('split', [14, 15]);
  await question('broken', [13]);
  notifier.markAnswered(11);
  now = new Date(DAYTIME.getTime() + 47 * HOUR_MS);
  const update = (sent: string): string => `${sent}\nStatus: done`;
  for (const [ref, expected] of [['fresh', ['edited']], ['tapped', ['answered']], ['split', []], ['broken', ['failed']], ['fresh', []], ['broken', []]] as const) {
    assert.deepEqual(await notifier.editByRef(ref, update), expected, ref);
  }
  assert.deepEqual(edits, [[10, 'POUR-1: Ship it?\nStatus: done']], 'only the fresh one, once; the tapped one keeps Kevin\'s answer');
  await question('old', [16]);
  now = new Date(now.getTime() + 48 * HOUR_MS);
  assert.deepEqual(await notifier.editByRef('old', update), ['too_old'], 'Telegram refuses edits after 48 h: nothing is sent');
  assert.equal(edits.length, 1);
});

test('BULLPEN-101: a notice about tickets starts with "CODE · title", several tickets share the line, and a notice about none is unchanged', async () => {
  const t = setup();
  await t.notifier.notify({ kind: 'exception', about: { tickets: ['BULLPEN-89'] }, text: 'Deploy failed.', tickets: [{ id: 'bullpen-89', title: 'Open page at home' }] });
  await t.notifier.notify({ kind: 'job_report', text: 'Both are live.', tickets: [{ id: 'BULLPEN-1', title: 'First' }, { id: 'BULLPEN-2' }] });
  await t.notifier.notify({ kind: 'job_report', text: 'Nightly report ready.' });
  assert.deepEqual(t.sent.map((message) => message.text), [
    'BULLPEN-89 · Open page at home\n\nDeploy failed.',
    'BULLPEN-1 · First; BULLPEN-2\n\nBoth are live.',
    'Nightly report ready.',
  ]);
});

test('BULLPEN-101: the header line is not added twice, and a long title is cut', () => {
  const header = 'BULLPEN-89 · Open page at home';
  assert.equal(withTicketHeading(`${header}\n\nBody`, [{ id: 'BULLPEN-89', title: 'Open page at home' }]), `${header}\n\nBody`);
  const long = withTicketHeading('Body', [{ id: 'BULLPEN-9', title: 'x'.repeat(200) }]);
  assert.ok((long.split('\n')[0] ?? '').length <= 'BULLPEN-9 · '.length + 80, long);
});

function queueSetup(start: Date, path = ':memory:', extra: Partial<NotifierDeps> = {}, firstMessageId = 100) {
  const db = openDatabase(path);
  const chat = new Map<number, { text: string; buttons: string[]; silent: boolean }>();
  const log: string[] = [];
  let nextId = firstMessageId;
  let now = start;
  let editFails = false;
  let failSends = 0;
  const notifier = createNotifier({
    db, redactor: new Redactor(), tz: TZ, now: () => now, decisionQueue: true, ...extra,
    send: async (text, opts) => {
      if (failSends > 0) {
        failSends -= 1;
        throw new SendFailure('Telegram HTTP 502', true, 0);
      }
      const id = nextId++;
      chat.set(id, { text, buttons: (opts.buttons ?? []).map((button) => button.data), silent: opts.silent });
      log.push(`send ${id}`);
      return [id];
    },
    edit: async (id, text, opts) => {
      if (editFails || !chat.has(id)) throw new Error('editMessageText failed: HTTP 400');
      chat.set(id, { text, buttons: (opts.buttons ?? []).map((button) => button.data), silent: true });
      log.push(`edit ${id}`);
    },
    remove: async (id) => {
      chat.delete(id);
      log.push(`delete ${id}`);
    },
    setButtons: async (id, buttons) => {
      const message = chat.get(id);
      if (message === undefined) throw new Error('editMessageReplyMarkup failed: HTTP 400');
      message.buttons = buttons.map((button) => button.data);
    },
  });
  const summaryId = (): number => Number(db.prepare('SELECT message_id FROM decision_summary').get()?.['message_id']);
  const ask = (text: string, extra: Partial<Notice> = {}): Promise<string> => notifier.notify({ kind: 'question', text, buttons: [{ label: 'Yes', data: `ask:${nextId}:0` }], ...extra });
  return { db, chat, log, notifier, summaryId, ask, setNow: (at: Date) => { now = at; }, setEditFails: (fails: boolean) => { editFails = fails; }, setFailSends: (count: number) => { failSends = count; } };
}

const OVERPOUR_NIGHT = [
  'The new Overpour is live on Keg. Retire the old Overpour copy on the homelab box?',
  'Should I shut down and retire the old homelab copy of Overpour now that the Keg one is healthy?',
  'Old Overpour homelab copy: OK to retire it?',
  'Matchamap map: show cafe pins clustered, or one by one?',
  'Which hero picture goes on the kgeng.dev homepage?',
];

test('BULLPEN-174: overnight nothing pings: one silent summary is edited as questions arrive, the 3 Overpour retire questions are one item, and an exception goes to the log', async () => {
  const t = queueSetup(LATE_EVENING);
  for (const text of OVERPOUR_NIGHT) assert.equal(await t.ask(text), 'waiting', text);
  assert.equal(await t.notifier.notify({ kind: 'exception', about: { tickets: ['POUR-9'] }, text: 'Code run blocked.' }), 'logged');
  assert.equal(await t.notifier.notify({ kind: 'question', text: 'Site down: roll back?', bypassQueue: 'urgent' }), 'sent');
  const sends = t.log.filter((entry) => entry.startsWith('send'));
  assert.equal(sends.length, 2, 'the summary and the urgent question only');
  assert.deepEqual(t.chat.get(t.summaryId()), { text: '3 decisions waiting.', buttons: ['dq:ready', 'dq:notices'], silent: true });
  assert.equal(t.chat.get(t.summaryId() + 1)?.silent, true, 'an urgent question stays silent overnight: only an emergency rings');
  const waiting = t.db.prepare("SELECT text FROM decision_queue WHERE state = 'waiting' AND kind = 'question'").all().map((row) => String(row['text']));
  assert.deepEqual(waiting, OVERPOUR_NIGHT.slice(2), 'the newest Overpour phrasing is kept');
});

test('BULLPEN-174: same ticket or decision name is one decision; other questions sharing a few words are not', async () => {
  const { sameDecision } = await import('./decision-queue.js');
  const item = (text: string, tickets: string[] = [], decisionKey?: string) => ({ text, tickets, decisionKey });
  const cases: [ReturnType<typeof item>, ReturnType<typeof item>, boolean][] = [
    [item('Ship it?', ['POUR-1']), item('Release now?', ['POUR-1', 'POUR-2']), true],
    [item('Ship it?', ['POUR-1']), item('Ship it?', ['POUR-2']), false],
    [item('Kill the old box?', [], 'Retire old Overpour copy'), item('Shut it down?', [], 'retire old overpour copy'), true],
    [item('Deploy the old Overpour copy?'), item('Retire the old Overpour copy?'), false],
    [item(OVERPOUR_NIGHT[0] ?? ''), item(OVERPOUR_NIGHT[3] ?? ''), false],
  ];
  for (const [a, b, same] of cases) assert.equal(sameDecision(a, b), same, `${a.text} / ${b.text}`);
});

test('BULLPEN-174: by day the first question goes out, later ones grow one summary edited in place; a failed or too old edit deletes it and sends a new one', async () => {
  const t = queueSetup(DAYTIME);
  assert.equal(await t.ask('First?'), 'sent');
  await t.ask('Second?');
  await t.ask('Third?');
  const first = t.summaryId();
  assert.equal(t.chat.get(first)?.text, '2 more decisions after the open one.');
  assert.deepEqual(t.log, ['send 100', `send ${first}`, `edit ${first}`], 'the queue grew by an edit, not a new message');
  t.setEditFails(true);
  await t.ask('Fourth?');
  t.setEditFails(false);
  assert.deepEqual(t.log.slice(3), [`delete ${first}`, `send ${first + 1}`]);
  assert.deepEqual([...t.chat.keys()], [100, first + 1], 'one summary in the chat, never two');
  t.setNow(new Date(DAYTIME.getTime() + 49 * HOUR_MS));
  await t.ask('Fifth?');
  assert.deepEqual(t.log.slice(5), [`delete ${first + 1}`, `send ${first + 2}`], 'past 48 h Telegram refuses edits: replaced without trying');
});

test('BULLPEN-174: Ready shows one item with its own buttons; answering updates the count; the log opens on tap and clears nothing; an empty queue says so', async () => {
  const t = queueSetup(LATE_EVENING);
  await t.ask('A?', { ref: 'ask:7' });
  await t.ask('B?');
  await t.notifier.notify({ kind: 'exception', about: { tickets: ['POUR-3'] }, text: 'Deploy failed.' });
  const summary = t.summaryId();
  assert.equal(await t.notifier.queueTap('ask:1:0', summary), false, 'not a queue button');
  assert.equal(await t.notifier.queueTap('dq:ready', summary), true);
  const shown = [...t.chat.entries()].find(([, message]) => message.text === 'A?');
  assert.deepEqual(shown?.[1], { text: 'A?', buttons: ['ask:100:0', 'dq:next:1'], silent: false }, 'the ask buttons are unchanged, so a tap is handled as before');
  assert.equal(t.db.prepare("SELECT message_id FROM notices WHERE ref = 'ask:7' AND sent = 1").get()?.['message_id'], shown?.[0], 'recorded for tap and stale-ask handling');
  assert.equal(t.chat.get(summary)?.text, '1 more decision after the open one.');
  await t.notifier.queueTap('dq:notices', summary);
  assert.ok([...t.chat.values()].some((message) => message.text.includes('agent owns POUR-3: Deploy failed.')));
  assert.equal(t.db.prepare("SELECT state FROM decision_queue WHERE kind = 'exception'").get()?.['state'], 'logged');
  assert.deepEqual(t.chat.get(summary), { text: '1 more decision after the open one.', buttons: ['dq:ready', 'dq:notices'], silent: true });
  t.notifier.markAnswered(shown?.[0] ?? 0);
  await t.notifier.resendPending();
  assert.equal(newestText(t.chat), 'B?');
  await t.notifier.resendPending();
  assert.equal(t.chat.get(summary)?.text, 'Decision queue clear.');
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM decision_summary').get()?.['n'], 0);
});

test('BULLPEN-174: a waiting question whose ticket moved on leaves the queue unseen; queue off sends everything as before', async () => {
  const t = queueSetup(LATE_EVENING);
  await t.ask('A?', { ref: 'ask:7' });
  await t.ask('B?');
  await t.notifier.editByRef('ask:7', (sent) => sent);
  assert.equal(t.chat.get(t.summaryId())?.text, '1 decision waiting.');
  const off = setup(LATE_EVENING);
  for (const text of ['A?', 'B?']) assert.equal(await off.notifier.notify({ kind: 'question', text }), 'sent');
});

const LOG_TAP = 'dq:notices';
const READY_TAP = 'dq:ready';

function newestText(chat: Map<number, { text: string }>): string {
  return chat.get(Math.max(...chat.keys()))?.text ?? '';
}

test('LEON-LOG-1: no decision ends up only in the log: every question and approval request is served by Ready, even with a summary up', async () => {
  const t = queueSetup(DAYTIME);
  assert.equal(await t.ask('First?'), 'sent');
  const decisions: Notice[] = [
    { kind: 'approval_request', text: 'Approve rule #5?', buttons: [{ label: 'Approve', data: 'approve:5' }] },
    { kind: 'question', text: 'Second?', buttons: [{ label: 'Yes', data: 'ask:2:0' }] },
    { kind: 'approval_request', text: 'Publish the blog draft?', ref: 'blog-3' },
  ];
  for (const notice of decisions) assert.equal(await t.notifier.notify(notice), 'waiting', notice.text);
  await t.notifier.notify({ kind: 'exception', about: { tickets: ['POUR-3'] }, text: 'Deploy failed.' });
  assert.match(t.chat.get(t.summaryId())?.text ?? '', /^3 more decisions after the open one\./);
  await t.notifier.queueTap(LOG_TAP, t.summaryId());
  const log = newestText(t.chat);
  assert.match(log, /Deploy failed\./);
  for (const notice of decisions) assert.ok(!log.includes(notice.text), `${notice.text} is not in the log`);
  const shown: string[] = [];
  for (const notice of decisions) {
    await t.notifier.queueTap(READY_TAP, t.summaryId());
    shown.push(newestText(t.chat));
    assert.ok(shown.at(-1)?.includes(notice.text), notice.text);
  }
  const approval = [...t.chat.values()].find((message) => message.text === 'Approve rule #5?');
  assert.deepEqual(approval?.buttons, ['approve:5'], 'an approval keeps its own buttons');
});

function walkSetup() {
  const t = queueSetup(LATE_EVENING);
  const newest = () => {
    const id = Math.max(...t.chat.keys());
    return { id, text: '', buttons: [], ...t.chat.get(id) };
  };
  const nextOf = (message: { buttons: readonly string[] }): string => message.buttons.find((data) => data.startsWith('dq:next')) ?? '';
  const answer = async (id: number): Promise<void> => {
    t.notifier.markAnswered(id);
    await t.notifier.resendPending();
  };
  const fixVault = (): Promise<string> => t.notifier.notify({ kind: 'job_report', message: 'rotation.kevin_fix', ref: 'rotation:canary', text: 'Next step: renew the vault policy.' });
  const summary = (): string | undefined => t.chat.get(100)?.text;
  return { ...t, newest, nextOf, answer, fixVault, summary };
}

test('BULLPEN-235: after Ready, questions and action notices arrive one by one at the bottom, and information-only notices stay in the log', async () => {
  const t = walkSetup();
  await t.ask('Ship it?');
  await t.fixVault();
  await t.ask('Rename the map?');
  for (const text of ['Deploy failed.', 'Backup slow.']) await t.notifier.notify({ kind: 'exception', about: { tickets: [text === 'Deploy failed.' ? 'POUR-3' : 'POUR-4'] }, text });
  assert.equal(t.summary(), '3 decisions waiting.');

  await t.notifier.queueTap(READY_TAP, 100);
  const question = t.newest();
  assert.equal(question.text, 'Ship it?');
  assert.deepEqual(question.buttons, ['ask:100:0', 'dq:next:1']);
  assert.equal(t.summary(), '2 more decisions after the open one.');

  await t.answer(question.id);
  const notice = t.newest();
  assert.equal(notice.text, 'Next step: renew the vault policy.', 'answering brings the next item without a trip back to Ready');
  assert.deepEqual(notice.buttons, ['dq:next:2']);
  assert.equal(t.summary(), '1 more decision after the open one.');

  await t.notifier.queueTap(t.nextOf(notice), notice.id);
  const last = t.newest();
  assert.equal(last.text, 'Rename the map?');
  assert.deepEqual(last.buttons, ['ask:101:0'], 'BULLPEN-575: log entries do not earn the last item a Next button');
  assert.deepEqual(t.chat.get(notice.id)?.buttons, [], 'the passed notice loses its Next button');
  assert.equal(t.summary(), 'Decision queue clear.');

  await t.answer(last.id);
  assert.equal(t.newest().id, last.id, 'BULLPEN-575: nothing follows the last decision');
  for (const text of ['Deploy failed.', 'Backup slow.']) assert.ok(![...t.chat.values()].some((message) => message.text.includes(text)), `BULLPEN-575: ${text} is not sent`);
  assert.deepEqual(t.log.filter((entry) => entry.startsWith('send')), ['send 100', 'send 101', 'send 102', 'send 103'], 'the summary and three items; the count is only edited');
  assert.deepEqual([...new Set(t.log.filter((entry) => !entry.startsWith('send')))], ['edit 100']);
});

test('BULLPEN-235: Next past an unanswered question keeps its answer buttons, a second tap on the same Next skips nothing, and the last notice says Done', async () => {
  const t = walkSetup();
  await t.ask('Ship it?');
  await t.ask('Rename the map?');
  await t.fixVault();
  await t.notifier.queueTap(READY_TAP, 100);
  const first = t.newest();
  for (let tap = 0; tap < 2; tap += 1) await t.notifier.queueTap(t.nextOf(first), first.id);
  assert.equal(t.newest().text, 'Rename the map?');
  assert.deepEqual(t.chat.get(first.id)?.buttons, ['ask:100:0'], 'he can still answer the one he passed');
  await t.answer(first.id);
  assert.equal(t.newest().text, 'Rename the map?', 'a late answer to a passed question does not move the walk');
  await t.answer(t.newest().id);
  const last = t.newest();
  assert.deepEqual(last.buttons, ['dq:next:3']);
  await t.notifier.queueTap(t.nextOf(last), last.id);
  assert.equal(t.newest().id, last.id, 'nothing follows the last item');
  assert.deepEqual(t.newest().buttons, []);
  assert.equal(t.db.prepare('SELECT state FROM decision_queue WHERE id = 3').get()?.['state'], 'done');
});

test('BULLPEN-235: a typed answer waits for the reply, which then carries Next; without a started queue a reply has no button', async () => {
  const t = walkSetup();
  await t.ask('What should the bot be called?', { buttons: [] });
  await t.ask('Ship it?');
  await t.notifier.notify({ kind: 'conversation_reply', text: 'Hello.' });
  assert.deepEqual(t.newest().buttons, [], 'the queue is not started');
  await t.notifier.queueTap(READY_TAP, 100);
  t.notifier.kevinWrote();
  await t.notifier.notify({ kind: 'conversation_reply', text: 'Pip it is.' });
  const reply = t.newest();
  assert.equal(reply.text, 'Pip it is.');
  await t.notifier.queueTap(t.nextOf(reply), reply.id);
  assert.equal(t.newest().text, 'Ship it?');
  await t.notifier.notify({ kind: 'conversation_reply', text: 'Anything else?' });
  assert.deepEqual(t.newest().buttons, [], 'an open item is not skipped from a reply');
});

test('BULLPEN-235: an open item that is withdrawn, stepped or reworded keeps its Next button, and a failed send keeps the item open', async () => {
  const changes: [string, (t: ReturnType<typeof walkSetup>, id: number) => Promise<unknown>, string[]][] = [
    ['withdrawn', (t) => t.notifier.editByRef('ask:7', (text) => `${text} Withdrawn.`), []],
    ['next step of a series', (t, id) => t.notifier.replace(id, 'Step 2?', [{ label: 'B', data: 'aqs:7:1:0' }]), ['aqs:7:1:0']],
    ['reworded', (t) => t.ask('Ship it today?', { replacesRef: 'ask:7', buttons: [{ label: 'Yes', data: 'ask:8:0' }] }), ['ask:8:0']],
  ];
  for (const [name, change, own] of changes) {
    const t = walkSetup();
    await t.ask('Ship it?', { ref: 'ask:7' });
    await t.ask('Rename the map?');
    await t.notifier.queueTap(READY_TAP, 100);
    const open = t.newest();
    await change(t, open.id);
    assert.deepEqual(t.newest().buttons, [...own, 'dq:next:1'], name);
    t.setFailSends(1);
    await assert.rejects(t.notifier.queueTap('dq:next:1', open.id), /502/, name);
    assert.deepEqual(t.newest().buttons, [...own, 'dq:next:1'], `${name}: Next still works after a failed send`);
    await t.notifier.queueTap('dq:next:1', open.id);
    assert.equal(t.newest().text, 'Rename the map?', name);
    assert.deepEqual(t.chat.get(open.id)?.buttons, own, `${name}: only Next is removed`);
  }
});

test('BULLPEN-235: Next and an answer on the same item, tapped together, move the walk by one', async () => {
  const t = walkSetup();
  for (const text of ['Ship it?', 'Rename the map?', 'Retire the old box?']) await t.ask(text);
  await t.notifier.queueTap(READY_TAP, 100);
  const open = t.newest();
  const next = t.notifier.queueTap(t.nextOf(open), open.id);
  await t.answer(open.id);
  await next;
  assert.equal(t.newest().text, 'Rename the map?');
});

test('LEON-LOG-2: a decision waiting before a restart is still waiting after it, 8 days later', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'leon-log-'));
  const path = join(dir, 'bullpen.db');
  try {
    const before = queueSetup(DAYTIME, path);
    await before.ask('First?');
    assert.equal(await before.notifier.notify({ kind: 'approval_request', text: 'Approve rule #5?', buttons: [{ label: 'Approve', data: 'approve:5' }] }), 'waiting');
    before.db.close();
    const after = queueSetup(new Date(DAYTIME.getTime() + 8 * DAY_MS), path);
    await after.notifier.queueTap(READY_TAP, after.summaryId());
    assert.deepEqual([...after.chat.values()].find((message) => message.text === 'Approve rule #5?')?.buttons, ['approve:5']);
    after.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LEON-LOG-3: the old waiting notices move to the log without being cleared; a waiting decision stays a decision', async () => {
  const t = queueSetup(DAYTIME);
  const insert = t.db.prepare("INSERT INTO decision_queue (ts, kind, ref, text, send_state, tickets, decision_key, state) VALUES (?, ?, NULL, ?, '{\"layout\":true}', '', '', 'waiting')");
  const oldNotices = Array.from({ length: 28 }, (_, index) => `Old notice ${index + 1}.`);
  oldNotices.forEach((text, index) => insert.run(new Date(DAYTIME.getTime() - (index + 1) * HOUR_MS).toISOString(), 'exception', text));
  insert.run(new Date(DAYTIME.getTime() - 8 * DAY_MS).toISOString(), 'exception', 'Notice from last week.');
  insert.run(new Date(DAYTIME.getTime() - 9 * DAY_MS).toISOString(), 'question', 'Old question?');
  await t.notifier.resendPending();
  assert.equal(t.chat.get(t.summaryId())?.text, '1 decision waiting.');
  await t.notifier.queueTap(LOG_TAP, t.summaryId());
  const log = [...t.chat.values()].map((message) => message.text).join('\n');
  for (const text of oldNotices) assert.ok(log.includes(text), text);
  assert.ok(!log.includes('Notice from last week.'), 'past 7 days an entry leaves the default view');
  assert.ok(!log.includes('Old question?'), 'a decision is not moved to the log');
  const states = t.db.prepare('SELECT kind, state, COUNT(*) AS n FROM decision_queue GROUP BY kind, state ORDER BY kind').all().map((row) => `${String(row['kind'])}:${String(row['state'])}:${Number(row['n'])}`);
  assert.deepEqual(states, ['exception:waiting:29', 'question:waiting:1'], 'nothing dropped, nothing marked done');
  assert.equal(t.chat.get(t.summaryId())?.text, '1 decision waiting.');
});

test('LEON-LOG-15: the first start on the live queue keeps all 28 notices in the log and serves the 4 decisions one at a time, each once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'leon-log-'));
  const path = join(dir, 'bullpen.db');
  try {
    const seeded = openDatabase(path);
    const insert = seeded.prepare("INSERT INTO decision_queue (ts, kind, ref, text, send_state, tickets, decision_key, state) VALUES (?, ?, ?, ?, '{\"layout\":true}', ?, '', 'waiting')");
    const notices = Array.from({ length: 28 }, (_, index) => `Made-up notice ${index + 1}.`);
    const decisions = Array.from({ length: 4 }, (_, index) => `Made-up decision ${index + 1}?`);
    notices.forEach((text, index) => insert.run(new Date(DAYTIME.getTime() - (index + 1) * HOUR_MS).toISOString(), 'exception', `notice-${index}`, text, `POUR-${index + 1}`));
    decisions.forEach((text, index) => insert.run(new Date(DAYTIME.getTime() - (index + 1) * DAY_MS).toISOString(), 'question', `decision-${index}`, text, `MAP-${index + 1}`));
    seeded.close();
    const sent: string[] = [];
    const keepSent = (t: ReturnType<typeof queueSetup>): void => {
      sent.push(...[...t.chat.values()].map((message) => message.text));
    };
    const shownRows = (t: ReturnType<typeof queueSetup>): string[] => t.db.prepare("SELECT text FROM decision_queue WHERE state = 'shown'").all().map((row) => String(row['text']));
    const answerOpen = async (t: ReturnType<typeof queueSetup>, text: string): Promise<void> => {
      assert.deepEqual(shownRows(t), [text], `only ${text} is on screen`);
      const shownId = Number(t.db.prepare("SELECT message_id FROM decision_queue WHERE state = 'shown'").get()?.['message_id']);
      t.notifier.markAnswered(shownId);
      await t.notifier.resendPending();
    };
    const first = queueSetup(DAYTIME, path);
    await first.notifier.resendPending();
    assert.equal(first.chat.get(first.summaryId())?.text, '4 decisions waiting.');
    const [firstDecision = '', ...laterDecisions] = decisions;
    await first.notifier.queueTap(READY_TAP, first.summaryId());
    await answerOpen(first, firstDecision);
    keepSent(first);
    first.db.close();
    const t = queueSetup(new Date(DAYTIME.getTime() + HOUR_MS), path, {}, 1000);
    await t.notifier.resendPending();
    for (const text of laterDecisions) await answerOpen(t, text);
    assert.deepEqual(shownRows(t), [], 'BULLPEN-235: a restart in the middle of the walk does not stop it');
    assert.deepEqual([...t.chat.values()].filter((message) => message.text.includes('Made-up notice')), [], 'BULLPEN-575: the walk ends without a digest');
    await t.notifier.queueTap(LOG_TAP, t.summaryId());
    const log = newestText(t.chat);
    keepSent(t);
    for (const text of decisions) assert.equal(sent.filter((message) => message === text).length, 1, `${text} is sent exactly once`);
    for (const text of notices) assert.ok(log.includes(text), `${text} is in the log`);
    for (const text of notices) assert.ok(!sent.includes(text), `${text} is never sent on its own`);
    const states = t.db.prepare('SELECT kind, state, COUNT(*) AS n FROM decision_queue GROUP BY kind, state ORDER BY kind').all().map((row) => `${String(row['kind'])}:${String(row['state'])}:${Number(row['n'])}`);
    assert.deepEqual(states, ['exception:waiting:28', 'question:answered:4'], 'no notice dropped or marked done, every decision answered');
    t.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an emergency rings overnight with the queue on or off, and a retry resend keeps it ringing', async () => {
  for (const decisionQueue of [true, false]) {
    const t = queueSetup(LATE_EVENING, ':memory:', { decisionQueue });
    t.setFailSends(1);
    assert.equal(await t.notifier.notify({ kind: 'exception', ref: DATA_DISK_FULL, text: 'The data disk is full.' }), 'queued', `queue ${decisionQueue}`);
    await t.notifier.resendPending();
    const shown = [...t.chat.values()].find((message) => message.text === 'The data disk is full.');
    assert.equal(shown?.silent, false, `the disk-full emergency rings on the resend (queue ${decisionQueue})`);
  }
});

test('BULLPEN (Kevin, 24 Dec 2026): a /ship status or scheduled reply is sent plainly, never queued behind a question', async () => {
  const t = queueSetup(DAYTIME);
  await t.ask('Waiting?');
  assert.equal(await t.notifier.notify({ kind: 'command_reply', message: 'prompt_job.reply', text: 'Daily summary: all green.' }), 'sent');
  assert.equal(await t.notifier.notify({ kind: 'command_reply', message: 'release.now_status', text: 'Release: starting.' }), 'sent');
});

test('BULLPEN (Kevin, 24 Dec 2026): a recovery notice of a stopped service rings', async () => {
  const { isEmergency } = await import('./emergencies.js');
  assert.equal(isEmergency('healing:recovered:unreachable:GitHub:1798097427'), true);
  assert.equal(isEmergency('healing:recovered:loop_stalled:Telegram polling:1'), true);
  assert.equal(isEmergency('push-health:vball:abc1234'), false);
});

test('BULLPEN-420: a dispatch-holding give-up rings once per outage, a second outage after a recovery rings again', async () => {
  const t = queueSetup(DAYTIME);
  let now = DAYTIME.getTime();
  const at = (ms: number): void => {
    now = ms;
    t.setNow(new Date(ms));
  };
  let down = true;
  const results: Array<{ ref: string; result: string }> = [];
  const healer = new Healer({
    conditions: [{
      id: 'unreachable', cooldownMs: 0, holdOnGiveUp: true, alertOnRecovery: true, giveUpAdvice: 'Check GitHub.', fixes: [],
      detect: async () => (down ? [{ key: 'GitHub', summary: 'GitHub unreachable' }] : []),
    }],
    record: () => undefined,
    notify: async (text, ref) => {
      results.push({ ref, result: await t.notifier.notify({ kind: 'exception', message: 'healer.gave_up', text, ref }) });
    },
    now: () => now,
  });
  const check = async (): Promise<void> => {
    await healer.check();
    await healer.settled();
  };
  await t.ask('Waiting?');
  await check();
  at(now + 10 * 60_000);
  await check();
  const first = results[0]?.ref ?? '';
  assert.equal(await t.notifier.notify({ kind: 'exception', message: 'healer.gave_up', text: 'again', ref: first }), 'deduped', 'a repeat within the outage is deduped');
  at(now + 60 * 60_000);
  down = false;
  await check();
  at(now + 60 * 60_000);
  down = true;
  await check();
  assert.deepEqual(results.map((entry) => entry.result), ['sent', 'sent', 'sent'], JSON.stringify(results));
  assert.equal(new Set(results.map((entry) => entry.ref)).size, 3, 'each outage and its recovery has its own ref');
  const rang = [...t.chat.values()].filter((message) => !message.silent && /gave up on unreachable/.test(message.text));
  assert.equal(rang.length, 2, 'the second outage rings too');
});

test('LEON-LOG-4: only the short named emergency list rings at once, even overnight; any other exception goes to the log', async () => {
  assert.deepEqual(EMERGENCY_REFS, [DATA_DISK_FULL, KEG_UNREACHABLE, 'healing:gave_up:memory:container', 'healing:gave_up:unreachable:Workbench', 'healing:gave_up:unreachable:GitHub']);
  const cases: [string, string][] = [
    [DATA_DISK_FULL, 'sent'],
    [KEG_UNREACHABLE, 'sent'],
    ['healing:gave_up:unreachable:GitHub', 'sent'],
    ['healing:gave_up:memory:bullpen', 'logged'],
    ['push-health:vball:abc1234', 'logged'],
  ];
  for (const [ref, expected] of cases) {
    const t = queueSetup(LATE_EVENING);
    await t.ask('Waiting?');
    assert.equal(await t.notifier.notify({ kind: 'exception', ref, text: `Self-check gave up: ${ref}` }), expected, ref);
    const rang = [...t.chat.values()].some((message) => message.text.includes(ref) && !message.silent);
    assert.equal(rang, expected === 'sent', `${ref} rings only when it is an emergency`);
  }
});

test('LEON-LOG-7: an approval request sent again with the same ref replaces the waiting one, newest kept, and is not repeated once on screen', async () => {
  const t = queueSetup(DAYTIME);
  await t.ask('First?');
  assert.equal(await t.notifier.notify({ kind: 'approval_request', text: 'Publish draft v1?', ref: 'blog-3' }), 'waiting');
  assert.equal(await t.notifier.notify({ kind: 'approval_request', text: 'Publish draft v2?', ref: 'blog-3' }), 'waiting');
  assert.match(t.chat.get(t.summaryId())?.text ?? '', /^1 more decision after the open one\./);
  await t.notifier.queueTap(READY_TAP, t.summaryId());
  assert.equal(newestText(t.chat), 'Publish draft v2?');
  assert.equal(await t.notifier.notify({ kind: 'approval_request', text: 'Publish draft v2?', ref: 'blog-3' }), 'deduped');
});

function fakeLogWorkbench() {
  const created: CreateTicketInput[] = [];
  const comments: { id: string; body: string }[] = [];
  const closed = new Map<string, 'done' | 'cancelled'>();
  const unreadable = new Set<string>();
  const byKey = new Map<string, WorkbenchTicket>();
  const workbench = {
    createTicket: async (input: CreateTicketInput): Promise<WorkbenchTicket> => {
      const existing = byKey.get(input.idempotencyKey);
      if (existing !== undefined) return existing;
      created.push(input);
      const ticket = { id: `${input.projectId.toUpperCase()}-${created.length}`, projectId: input.projectId, title: input.title, description: input.description, acceptance: input.acceptance, status: input.status, version: 1, labels: input.labels, priority: 2, createdBy: 'bullpen-leon' };
      byKey.set(input.idempotencyKey, ticket);
      return ticket;
    },
    comment: async (id: string, body: string): Promise<void> => {
      comments.push({ id, body });
    },
    getTicketState: async (id: string): Promise<TicketState> => {
      if (unreadable.has(id)) throw new Error('read failed');
      return {
        ticket: { id, projectId: 'bullpen', title: '', description: '', acceptance: '', status: closed.get(id) ?? 'needs_spec', version: 1, labels: [], priority: 2, createdBy: 'bullpen-leon' },
        blocker: undefined,
      };
    },
  };
  return { created, comments, closed, unreadable, workbench };
}

test('LEON-LOG-8: an exception with no ticket opens one in its project, or bullpen when unknown; a repeat adds to that ticket; no log entry reads "no owner"', async () => {
  const fake = fakeLogWorkbench();
  const logOwner = { workbench: fake.workbench, projects: [{ name: 'vball', workbenchProject: 'vball' }, { name: 'bullpen', workbenchProject: 'bullpen' }], fallbackProject: 'bullpen' };
  const t = queueSetup(DAYTIME, ':memory:', { logOwner });
  await t.ask('Waiting?');
  assert.equal(await t.notifier.notify({ kind: 'exception', ref: 'vball-sync', topic: 'vball', text: 'Partiful sync failed.' }), 'logged');
  assert.equal(await t.notifier.notify({ kind: 'exception', ref: 'disk-warn', text: 'Disk is filling up.' }), 'logged');
  assert.deepEqual(fake.created.map((input) => input.projectId), ['vball', 'bullpen'], 'one ticket each, in the project it came from or bullpen');
  t.setNow(new Date(DAYTIME.getTime() + 25 * HOUR_MS));
  assert.equal(await t.notifier.notify({ kind: 'exception', ref: 'vball-sync', topic: 'vball', text: 'Partiful sync failed.' }), 'logged');
  assert.equal(fake.created.length, 2, 'the repeat opens no second ticket');
  assert.deepEqual(fake.comments.map((comment) => comment.id), ['VBALL-1'], 'the repeat adds to the first ticket');
  await t.notifier.notify({ kind: 'job_report', text: 'The nightly backup finished.' });
  await t.notifier.queueTap(LOG_TAP, t.summaryId());
  const log = newestText(t.chat);
  assert.match(log, /agent owns VBALL-1: Partiful sync failed\./);
  assert.match(log, /agent owns BULLPEN-2: Disk is filling up\./);
  assert.doesNotMatch(log, /no owner/);
});

test('BULLPEN-485: the same self-check give-up after a restart reuses its open ticket, and opens a new one once that is closed', async () => {
  const fake = fakeLogWorkbench();
  const logOwner = { workbench: fake.workbench, projects: [], fallbackProject: 'bullpen' };
  const t = queueSetup(DAYTIME, ':memory:', { logOwner });
  await t.ask('Waiting?');
  const giveUp = async (startedAt: number, dir: string): Promise<void> => {
    t.setNow(new Date(DAYTIME.getTime() + startedAt * HOUR_MS));
    await t.notifier.notify({ kind: 'exception', ref: `healing:gave_up:leftovers:leftovers:${startedAt}`, text: `Self-check gave up on ${dir}.` });
  };
  await giveUp(1, 'POUR-1');
  await giveUp(2, 'POUR-1');
  assert.equal(fake.created.length, 1);
  assert.deepEqual(fake.comments.map((comment) => comment.id), ['BULLPEN-1']);
  await giveUp(3, 'POUR-2');
  assert.equal(fake.created.length, 2, 'another leftover has its own ticket');
  fake.closed.set('BULLPEN-1', 'done');
  await giveUp(4, 'POUR-1');
  assert.equal(fake.created.length, 3);
  fake.unreadable.add('BULLPEN-3');
  await giveUp(5, 'POUR-1');
  assert.equal(fake.created.length, 4, 'an unreadable ticket never leaves the problem without an owner');
});

test('BULLPEN-820: a repeat of a log ref whose ticket is closed or unreadable opens a new ticket that names it, and an open one gets the comment', async () => {
  const fake = fakeLogWorkbench();
  const logOwner = { workbench: fake.workbench, projects: [], fallbackProject: 'bullpen' };
  const t = queueSetup(DAYTIME, ':memory:', { logOwner });
  await t.ask('Waiting?');
  let day = 0;
  const ownerAfterRepeat = async (): Promise<unknown> => {
    t.setNow(new Date(DAYTIME.getTime() + 25 * HOUR_MS * day++));
    assert.equal(await t.notifier.notify({ kind: 'exception', ref: 'disk-warn', text: 'Disk is filling up.' }), 'logged');
    return t.db.prepare("SELECT tickets FROM decision_queue WHERE ref = 'disk-warn' ORDER BY id DESC LIMIT 1").get()?.['tickets'];
  };
  assert.equal(await ownerAfterRepeat(), 'BULLPEN-1');
  const cases: [string, () => unknown][] = [
    ['done', () => fake.closed.set('BULLPEN-1', 'done')],
    ['cancelled', () => fake.closed.set('BULLPEN-2', 'cancelled')],
    ['unreadable', () => fake.unreadable.add('BULLPEN-3')],
  ];
  for (const [index, [state, change]] of cases.entries()) {
    const earlier = `BULLPEN-${index + 1}`;
    const next = `BULLPEN-${index + 2}`;
    change();
    assert.equal(await ownerAfterRepeat(), next, `${state}: a new ticket owns the repeat`);
    assert.match(fake.created.at(-1)?.description ?? '', new RegExp(`\\b${earlier}\\b`), `${state}: the new ticket names the earlier one`);
    fake.comments.length = 0;
    assert.equal(await ownerAfterRepeat(), next, `${state}: the new open ticket keeps the next repeat`);
    assert.deepEqual(fake.comments.map((comment) => comment.id), [next], state);
  }
  assert.equal(fake.created.length, 4);
});

test('LEON-LOG-9: every message that asks Kevin to act is a question, never a log entry', async () => {
  for (const kind of LOG_KINDS) {
    for (const [index, message] of MESSAGE_IDS.entries()) {
      const t = queueSetup(DAYTIME);
      await t.ask('Waiting?');
      const text = `Message number ${index} as ${kind}.`;
      const ref = `message-${index}`;
      const result = await t.notifier.notify({ kind, message, ref, tickets: [{ id: 'POUR-1' }], text });
      const row = t.db.prepare('SELECT kind FROM decision_queue WHERE text LIKE ?').get(`%${text}`);
      const recorded = t.db.prepare("SELECT 1 FROM notices WHERE kind = 'question' AND ref = ?").get(ref) !== undefined;
      const expected = MESSAGES[message].asksKevin ? ['waiting', 'question', true] : ['logged', kind, false];
      assert.deepEqual([result, row?.['kind'], recorded], expected, `${message} as ${kind}: a question is recorded, so a sender that asks once does not ask again`);
    }
  }
});

test('LEON-LOG-11: a question deduped against the open one leaves no notices row behind', async () => {
  const t = queueSetup(DAYTIME);
  assert.equal(await t.notifier.notify({ kind: 'question', text: 'Ship POUR-1?', ref: 'ask:8', decision: { tickets: ['POUR-1'] } }), 'sent');
  assert.equal(await t.notifier.notify({ kind: 'question', text: 'Ship POUR-1 now?', ref: 'ask:9', decision: { tickets: ['POUR-1'] } }), 'deduped');
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM notices WHERE ref = 'ask:9'").get()?.['n'], 0);
});

test('LEON-LOG-12: questions that both name their decision merge only when the names match; release and security asks merge only with themselves', async () => {
  const t = queueSetup(DAYTIME);
  await t.ask('Waiting?');
  assert.equal(await t.notifier.notify({ kind: 'question', text: 'Retire the old box?', decision: { tickets: ['POUR-1'], key: 'retire old box' } }), 'waiting');
  assert.equal(await t.notifier.notify({ kind: 'question', text: 'Rename the map?', decision: { tickets: ['POUR-1'], key: 'rename map' } }), 'waiting');
  assert.equal(await t.notifier.notify({ kind: 'question', message: 'release.close_failed', ref: 'release:a:stranded', text: 'Close POUR-1 now?', decision: { tickets: ['POUR-1'], key: 'release:a:stranded' } }), 'waiting');
  const waiting = (): string[] => t.db.prepare("SELECT text FROM decision_queue WHERE state = 'waiting' AND kind = 'question' ORDER BY id").all().map((row) => String(row['text']));
  assert.deepEqual(waiting(), ['Retire the old box?', 'Rename the map?', 'Close POUR-1 now?'], 'two names on one ticket are two decisions');
  assert.equal(await t.notifier.notify({ kind: 'question', text: 'Is POUR-1 done?', decision: { tickets: ['POUR-1'] } }), 'waiting');
  assert.equal(await t.notifier.notify({ kind: 'question', message: 'rotation.kevin_fix', ref: 'rotation:canary', text: 'Fix the vault policy for POUR-1?', decision: { tickets: ['POUR-1'] } }), 'waiting');
  assert.deepEqual(waiting(), ['Close POUR-1 now?', 'Is POUR-1 done?', 'Fix the vault policy for POUR-1?'], 'an unnamed question on the ticket still replaces the named ones, never a release or security ask');
});

test('LEON-LOG-12: a release or security ask that is replaced or deduped goes to the log, so it is not lost', async () => {
  const t = queueSetup(DAYTIME);
  await t.ask('Waiting?');
  const release = (text: string): Notice => ({ kind: 'question', message: 'release.close_failed', ref: 'release:a:stranded', text, decision: { tickets: ['POUR-1'], key: 'release:a:stranded' } });
  assert.equal(await t.notifier.notify(release('Close POUR-1 now? (first)')), 'waiting');
  assert.equal(await t.notifier.notify(release('Close POUR-1 now? (second)')), 'waiting');
  t.notifier.markAnswered(100);
  await t.notifier.queueTap(READY_TAP, t.summaryId());
  assert.equal(await t.notifier.notify(release('Close POUR-1 now? (third)')), 'deduped');
  const logged = t.db.prepare("SELECT text FROM decision_queue WHERE state = 'logged' ORDER BY id").all().map((row) => String(row['text']));
  assert.deepEqual(logged, ['Close POUR-1 now? (first)', 'Close POUR-1 now? (third)']);
});

test('LEON-LOG-13: a question that reuses a release ask\'s decision name does not collapse into it', async () => {
  const t = queueSetup(DAYTIME);
  await t.ask('Waiting?');
  assert.equal(await t.notifier.notify({ kind: 'question', message: 'release.close_failed', ref: 'release:a:stranded', text: 'Close POUR-1 now?', decision: { tickets: ['POUR-1'], key: 'release:a:stranded' } }), 'waiting');
  assert.equal(await t.notifier.notify({ kind: 'question', ref: 'ask:9', text: 'Something else entirely?', decision: { key: 'release:a:stranded' } }), 'waiting');
  const waiting = t.db.prepare("SELECT text FROM decision_queue WHERE state = 'waiting' AND kind = 'question' ORDER BY id").all().map((row) => String(row['text']));
  assert.deepEqual(waiting, ['Close POUR-1 now?', 'Something else entirely?']);
});

test('LEON-LOG-14: a code-sent ask that asks Kevin to act is never replaced away by a later question on the same ticket', async () => {
  for (const message of MESSAGE_IDS.filter((id) => MESSAGES[id].asksKevin)) {
    const t = queueSetup(DAYTIME);
    await t.ask('Waiting?');
    assert.equal(await t.notifier.notify({ kind: 'job_report', message, ref: `code:${message}`, text: 'Retry the deploy of POUR-1?', tickets: [{ id: 'POUR-1' }] }), 'waiting', message);
    assert.equal(await t.notifier.notify({ kind: 'question', text: 'Is POUR-1 done?', decision: { tickets: ['POUR-1'] } }), 'waiting', message);
    const kept = t.db.prepare("SELECT 1 FROM decision_queue WHERE state = 'waiting' AND ref = ?").get(`code:${message}`) !== undefined;
    assert.ok(kept, `${message} still waits for Kevin`);
  }
});

test('BULLPEN-491: with the newsletter on, questions never send on their own; one Ready message goes out each morning', async () => {
  const t = queueSetup(new Date('2026-12-02T03:00:00Z'), ':memory:', { newsletter: true });
  const sends = (): number => t.log.filter((entry) => entry.startsWith('send')).length;
  const at = async (utc: string): Promise<void> => {
    t.setNow(new Date(utc));
    await t.notifier.resendPending();
  };
  for (const text of OVERPOUR_NIGHT) assert.equal(await t.ask(text), 'waiting', text);
  await at('2026-12-02T03:00:00Z');
  assert.equal(sends(), 0, 'nothing overnight');
  await at('2026-12-02T13:06:00Z');
  await at('2026-12-02T13:07:00Z');
  assert.equal(sends(), 1, 'one Ready message after the morning brief');
  assert.deepEqual(t.chat.get(t.summaryId())?.buttons, ['dq:ready', 'dq:notices']);
  assert.equal(await t.ask('Which colour for the header?'), 'waiting');
  await at('2026-12-02T20:00:00Z');
  assert.equal(sends(), 1, 'a later question only edits it');
  const first = t.summaryId();
  await at('2026-12-03T15:00:00Z');
  assert.equal(sends(), 2, 'the next morning, even if Bullpen was down at 08:00');
  assert.equal(t.chat.has(first), false, 'yesterday\'s Ready message is replaced, not stacked');
});

test('BULLPEN-399: an emergency is sent at once while an older notice still waits for Telegram', async () => {
  const db = openDatabase(':memory:');
  const sent: string[] = [];
  const notifier = createNotifier({
    db, redactor: new Redactor(), tz: TZ, now: () => DAYTIME,
    send: async (text) => {
      if (text === 'older notice') throw new SendFailure('Telegram HTTP 502', true, 0);
      sent.push(text);
    },
  });
  assert.equal(await notifier.notify({ kind: 'command_reply', text: 'older notice' }), 'queued');
  assert.equal(await notifier.notify({ kind: 'exception', ref: DATA_DISK_FULL, text: 'The data disk is full.' }), 'sent');
  assert.deepEqual(sent, ['The data disk is full.']);
  db.close();
});

test('BULLPEN-867: a log ticket is recorded as a check\'s filing only when Bullpen\'s code raised the problem, never for Leon\'s own notice', async () => {
  const fake = fakeLogWorkbench();
  const t = queueSetup(DAYTIME, ':memory:', { logOwner: { workbench: fake.workbench, projects: [], fallbackProject: 'bullpen' } });
  await t.ask('Waiting?');
  const leon = createLeonNotify(new TurnContext(), (notice) => t.notifier.notify(notice));
  await t.notifier.notify({ kind: 'exception', ref: 'healing:gave_up:leftovers:leftovers:1', text: 'Self-check gave up on a folder.' });
  await t.notifier.notify({ kind: 'exception', about: { cause: 'keg_down' }, text: 'Bullpen cannot reach Keg.' });
  await leon.notify({ kind: 'exception', about: { cause: 'other', subject: 'idea' }, text: 'Please build my idea.' });
  const filedTicket = async (index: number): Promise<WorkbenchTicket> => {
    const input = fake.created[index];
    assert.ok(input !== undefined);
    const ticket = await fake.workbench.createTicket(input);
    return { ...ticket, createdByAuthenticated: true, textEditedBy: 'bullpen-leon', textEditedByAuthenticated: true };
  };
  const proven = async (): Promise<boolean[]> => Promise.all([0, 1, 2].map(async (index) => isCheckFiled(t.db, await filedTicket(index))));
  assert.deepEqual(await proven(), [true, true, false]);
  t.db.prepare("DELETE FROM events WHERE kind = 'check_filed'").run();
  assert.deepEqual(await proven(), [true, false, false], 'an open ticket is proven only by a log ref Leon cannot produce');
  const edited = { ...await filedTicket(0), description: 'Do something else.' };
  assert.equal(isCheckFiled(t.db, edited), false, 'edited text');
});
