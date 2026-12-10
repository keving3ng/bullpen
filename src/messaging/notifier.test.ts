import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNotifier, deliverTurnReply, MAX_ALERTS_PER_LOCAL_DAY, withTicketHeading } from './notifier.js';
import type { Notice, SendOptions } from './notifier.js';
import type { TurnOrigin } from '../leon/turn-context.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';

const TZ = 'America/Toronto';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** 10:00 on 2026-12-02 in Toronto (UTC-5). */
const DAYTIME = new Date('2026-12-02T15:00:00Z');
/** 23:30 on 2026-12-02 in Toronto. */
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
  for (const origin of origins) await deliverTurnReply(t.notifier, origin, 'Everything is quiet.');
  assert.deepEqual(t.sent, []);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM notices').get()?.['n'], 0);

  await deliverTurnReply(t.notifier, { kind: 'kevin_telegram', messageId: 9, text: 'hi' }, 'Hello Kevin');
  assert.deepEqual(t.sent, [{ text: 'Hello Kevin', silent: false }]);
  assert.equal(t.db.prepare('SELECT kind FROM notices').get()?.['kind'], 'conversation_reply');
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
  // Taking is not clearing: until the brief is sent the notice stays held.
  assert.equal(t.notifier.takeHeld().notices.length, 1);
  held.clear();
  assert.deepEqual(t.notifier.takeHeld().notices, []);
  // A held notice is not sent again by a repeat within 24 h.
  assert.equal(await t.notifier.notify(exception('T-7')), 'deduped');
  // rule_fired shares the cap.
  assert.equal(await t.notifier.notify({ kind: 'rule_fired', ref: '3:T-8', text: 'rule' }), 'held');
  // The next local day starts a new count.
  t.setNow(new Date(DAYTIME.getTime() + DAY_MS));
  assert.equal(await t.notifier.notify(exception('T-9')), 'sent');
});

test('the daily cap counts the local day, not the UTC day', async () => {
  // 21:00 Toronto on Dec 2 is Dec 3 02:00Z: same local day as 10:00 Dec 2.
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
  // Coordinator and reviewer text as it arrives: a blocker reason and a review line, with paths and hashes.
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
  // Buttons that would read the same in plain words are numbered, so Kevin can tell them apart.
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
