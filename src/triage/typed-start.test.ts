import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import type { TicketState, WorkbenchTicket } from '../clients/workbench.js';
import type { TurnOrigin } from '../leon/turn-context.js';
import { createNotifier } from '../messaging/notifier.js';
import type { Notifier } from '../messaging/notifier.js';
import { parseTriageTap, triageButtons, triageNoticeRef } from '../messaging/triage-buttons.js';
import { createOwnerMessageRouter } from '../owner-router.js';
import { NO_CUTOVER } from '../creator-auth.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import type { OwnerMessage } from '../telegram.js';
import { recordTriaged, storedBlockedQuestion } from './events.js';
import { enforceProvenance } from './provenance.js';
import { createTriageTapHandler } from './tap.js';
import { createTypedStartHandler } from './typed-start.js';
import { singleQuestion } from '../messaging/kevin-format.js';
import { recordWithdrawnButton } from '../messaging/withdrawn-buttons.js';

let NOW = new Date('2026-12-24T17:00:00Z');
const CUTOVER = NO_CUTOVER;

function outsideTicket(id: string): WorkbenchTicket {
  return { id, projectId: 'pour', title: 't', description: '', acceptance: '', status: 'needs_spec', version: 8, labels: [], priority: 2, createdBy: 'github-sync' };
}

interface World {
  db: DatabaseSync;
  notifier: Notifier;
  sent: string[];
  updates: Array<[string, Record<string, unknown>]>;
  comments: string[];
  started: string[];
  leonTurns: string[];
  askReplies: string[];
  origins: TurnOrigin[];
  route: (message: OwnerMessage) => Promise<void>;
  tap: (data: string) => Promise<void>;
}

function world(): World {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const sent: string[] = [];
  const updates: World['updates'] = [];
  const comments: string[] = [];
  const started: string[] = [];
  const leonTurns: string[] = [];
  const askReplies: string[] = [];
  const origins: TurnOrigin[] = [];
  const notifier = createNotifier({ db, redactor, tz: 'UTC', now: () => NOW, send: async (text) => { sent.push(text); } });
  const latestQuestion = (id: string): string => {
    const row = db.prepare("SELECT id FROM events WHERE kind = 'triage' AND ticket = ? ORDER BY id DESC LIMIT 1").get(id);
    return storedBlockedQuestion(db, Number(row?.['id']))?.question ?? '';
  };
  const handleTap = createTriageTapHandler({
    db, redactor, notifier,
    workbench: {
      getTicketState: async (id): Promise<TicketState> => ({ ticket: { ...outsideTicket(id), status: 'blocked', version: 9 }, blocker: { cause: 'user_input', reason: latestQuestion(id) } }),
      updateTicket: async (id, version, patch) => { updates.push([id, patch]); return { ...outsideTicket(id), status: String(patch['status']), version: version + 1 }; },
      comment: async (_id, body) => { comments.push(body); },
    },
    startNow: async (ticket) => { started.push(ticket.id); return `Started ${ticket.id}.`; },
  });
  const typedStart = createTypedStartHandler({ db, now: () => NOW, tap: handleTap, notify: (notice) => notifier.notify(notice) });
  const leon = { handle: async (text: string, origin: TurnOrigin): Promise<string> => { leonTurns.push(text); origins.push(origin); return 'leon reply'; } };
  const route = createOwnerMessageRouter({ db, redactor, leon, notifier, typedStart, ticketAnswers: async (reply) => { askReplies.push(reply.text); return undefined; }, holds: { tz: 'UTC', now: () => NOW, lookupTicket: async () => 'exists' } });
  const tap = async (data: string): Promise<void> => {
    const parsed = parseTriageTap(data);
    assert.ok(parsed, data);
    await handleTap(parsed);
  };
  return { db, notifier, sent, updates, comments, started, leonTurns, askReplies, origins, route, tap };
}

function triageOutside(w: World, id: string, recommend: 'none' | 'Not now' = 'none'): string[] {
  const decision = enforceProvenance(outsideTicket(id), { action: 'ready', fields: { acceptance: undefined, workType: undefined, addDependsOn: [] } }, CUTOVER);
  recordTriaged(w.db, new Redactor(), { projectId: 'pour', ticketId: id, version: 8 }, decision, { fields: ['status', 'blocker'], commented: true, version: 9, textFingerprint: 'fp' });
  const row = w.db.prepare("SELECT id FROM events WHERE kind = 'triage' AND ticket = ? ORDER BY id DESC LIMIT 1").get(id);
  if (recommend === 'none') w.db.prepare("UPDATE events SET payload = json_remove(payload, '$.recommended') WHERE id = ?").run(Number(row?.['id']));
  const question = storedBlockedQuestion(w.db, Number(row?.['id']));
  assert.ok(question);
  return triageButtons(question).map((button) => button.data);
}

async function showQuestion(w: World, id: string, recommend: 'none' | 'Not now' = 'none'): Promise<string[]> {
  const data = triageOutside(w, id, recommend);
  const row = w.db.prepare("SELECT id FROM events WHERE kind = 'triage' AND ticket = ? ORDER BY id DESC LIMIT 1").get(id);
  const question = storedBlockedQuestion(w.db, Number(row?.['id']));
  assert.ok(question);
  const { recommended } = question;
  const text = recommended === undefined ? question.question : singleQuestion({ question: question.question, option: recommended.option, reason: recommended.reason });
  await w.notifier.notify({ kind: 'question', text, ref: triageNoticeRef(question.eventId), buttons: triageButtons(question), tickets: [{ id }] });
  return data;
}

test('BULLPEN-421: a typed yes to the one start question on screen starts that ticket exactly as the Start now tap does', async () => {
  const outcomes: string[] = [];
  for (const how of ['tap Start now', 'typed yes'] as const) {
    const w = world();
    const buttons = await showQuestion(w, 'POUR-4');
    assert.match(w.sent[0] ?? '', /Add it to the queue, or start it now\?/);
    if (how === 'tap Start now') await w.tap(buttons[1] ?? '');
    else await w.route({ text: 'yes', messageId: 70 });
    assert.deepEqual(w.updates, [['POUR-4', { status: 'ready', blocker: null }]], how);
    assert.deepEqual(w.started, ['POUR-4'], how);
    assert.deepEqual(w.leonTurns, [], `${how}: handled in code, never a Leon turn`);
    assert.match(w.comments[0] ?? '', how === 'typed yes' ? /^Kevin chose: Start now \(via Telegram, Kevin typed yes\)\./ : /^Kevin chose: Start now \(via Telegram, on Kevin's tap\)\./);
    outcomes.push(w.sent.slice(1).join(' | '));
  }
  assert.equal(outcomes[0], outcomes[1], 'Kevin gets the same replies');
  assert.match(outcomes[1] ?? '', /POUR-4: Start now\. Moved to Ready and approved; starting it now/);
});

test('BULLPEN-452: a named yes starts nothing once Kevin said Not now, Leon asked again, or the question was withdrawn', async () => {
  const cases: Array<[string, (w: World, buttons: string[]) => Promise<void>]> = [
    ['Not now tapped', async (w, buttons) => { await w.tap(buttons[2] ?? ''); }],
    ['Leon asked again', async (w) => { w.db.prepare("INSERT INTO events (ts, actor, kind, ticket, payload) VALUES (?, 'leon', 'ask', 'POUR-4', '{}')").run(new Date().toISOString()); }],
    ['withdrawn', async (w, buttons) => { recordWithdrawnButton(w.db, new Redactor(), buttons[0] ?? ''); }],
  ];
  for (const [name, arrange] of cases) {
    const w = world();
    await arrange(w, await showQuestion(w, 'POUR-4'));
    await w.route({ text: 'yes POUR-4', messageId: 70 });
    assert.deepEqual(w.started, [], name);
  }
});

test('BULLPEN-467: a named yes reaches Leon\'s newer question about the ticket only once Kevin has been shown it', async () => {
  const cases: Array<[string, 'none' | 'Not now', boolean]> = [['shown', 'none', true], ['shown, start question recommends Not now', 'Not now', true], ['queued, never shown', 'none', false]];
  for (const [name, recommend, shown] of cases) {
    const w = world();
    await showQuestion(w, 'POUR-4', recommend);
    const asked = w.db.prepare("INSERT INTO events (ts, actor, kind, ticket, payload) VALUES (?, 'leon', 'ask', 'POUR-4', '{}')").run(NOW.toISOString());
    if (shown) await w.notifier.notify({ kind: 'question', text: 'Use the paid service?', ref: `ask:${asked.lastInsertRowid}` });
    const sentBefore = w.sent.length;
    await w.route({ text: 'yes POUR-4', messageId: 70 });
    assert.deepEqual([w.askReplies, w.started], [shown ? ['yes POUR-4'] : [], []], name);
    assert.equal(/tap a button/.test(w.sent.slice(sentBefore).join(' ')), !shown, name);
  }
});

test('BULLPEN-452: a typed yes never starts a ticket the question recommends against starting', async () => {
  for (const text of ['yes', 'yes POUR-4']) {
    const w = world();
    await showQuestion(w, 'POUR-4', 'Not now');
    await w.route({ text, messageId: 70 });
    assert.deepEqual([w.updates, w.started, w.leonTurns], [[], [], []], text);
    assert.match(w.sent.at(-1) ?? '', /tap a button on the one you mean \(POUR-4\)/, text);
  }
});

test('BULLPEN-421: a yes that answers no single start question is never applied; one on a Tess question gets one line pointing to the buttons', async () => {
  const POINT = /^Your yes did not answer a question: tap a button on the one you mean \((.+)\)\.$/;
  const cases: Array<[string, (w: World) => Promise<void>, OwnerMessage, 'leon' | RegExp | string]> = [
    ['no question shown', async () => {}, { text: 'yes', messageId: 1 }, 'leon'],
    ['a question is not an answer', async (w) => { await showQuestion(w, 'POUR-4'); }, { text: 'yes?', messageId: 1 }, 'leon'],
    ['a voice yes', async (w) => { await showQuestion(w, 'POUR-4'); }, { text: 'yes', messageId: 1, voice: true }, 'leon'],
    ['a forwarded yes', async (w) => { await showQuestion(w, 'POUR-4'); }, { text: 'yes', messageId: 1, forwarded: true }, 'leon'],
    ['queued, never shown', async (w) => { triageOutside(w, 'POUR-4'); }, { text: 'yes', messageId: 1 }, 'leon'],
    ['Leon spoke after it', async (w) => {
      await showQuestion(w, 'POUR-4');
      await w.notifier.notify({ kind: 'conversation_reply', text: 'Want me to look at the logs?' });
    }, { text: 'yes', messageId: 1 }, 'leon'],
    ['a yes naming another ticket', async (w) => { await showQuestion(w, 'POUR-4'); }, { text: 'yes POUR-9', messageId: 1 }, 'leon'],
    ['two start questions', async (w) => { await showQuestion(w, 'POUR-4'); await showQuestion(w, 'POUR-5'); }, { text: 'yes', messageId: 1 }, 'POUR-4, POUR-5'],
    ['a tapped question and a new one', async (w) => {
      const first = await showQuestion(w, 'POUR-4');
      await w.tap(first[2] ?? '');
      await showQuestion(w, 'POUR-5');
    }, { text: 'ok', messageId: 1 }, /POUR-5: Start now/],
    ['a yes naming one of two', async (w) => { await showQuestion(w, 'POUR-4'); await showQuestion(w, 'POUR-5'); }, { text: 'yes POUR-5', messageId: 1 }, /POUR-5: Start now/],
  ];
  for (const [name, arrange, message, expected] of cases) {
    const w = world();
    await arrange(w);
    const before = { sent: w.sent.length, updates: w.updates.length };
    await w.route(message);
    const replies = w.sent.slice(before.sent);
    if (expected === 'leon') {
      assert.equal(w.leonTurns.length, 1, name);
      assert.equal(w.updates.length, before.updates, `${name}: nothing written`);
    } else if (typeof expected === 'string') {
      assert.deepEqual(w.leonTurns, [], name);
      assert.equal(replies.length, 1, `${name}: one short reply`);
      assert.equal(POINT.exec(replies[0] ?? '')?.[1], expected, name);
      assert.equal(w.updates.length, before.updates, `${name}: nothing written`);
      assert.deepEqual(w.started, [], name);
    } else {
      assert.deepEqual(w.leonTurns, [], name);
      assert.match(replies.join(' | '), expected, name);
      assert.deepEqual(w.started, ['POUR-5'], name);
    }
  }
});

test('BULLPEN-693: a typed reply that declines or does not answer a Tess question leaves its ticket unanswered', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  for (const text of ['POUR-1 Not now', 'POUR-1 sure thing', 'absolutely']) {
    const w = world();
    await showQuestion(w, 'POUR-1');
    await w.route({ text, messageId: 7 });
    const [origin] = w.origins;
    assert.deepEqual(origin?.kind === 'kevin_telegram' ? origin.unanswered : undefined, [{ ticket: 'POUR-1' }], text);
  }
});

test('BULLPEN-801: a post in a project topic since the question does not make his yes late', async () => {
  const w = world();
  await showQuestion(w, 'POUR-4');
  w.db.prepare("INSERT INTO notices (ts, kind, sent, held, text, topic) VALUES (?, 'job_report', 1, 0, 'topic news', 'pour')").run(NOW.toISOString());
  await w.route({ text: 'yes', messageId: 70 });
  assert.deepEqual(w.started, ['POUR-4']);
});

test('BULLPEN-801: a bare yes after a later job report starts nothing and sends the question again, which a yes then answers', async () => {
  const w = world();
  await showQuestion(w, 'POUR-4');
  await w.notifier.notify({ kind: 'job_report', text: 'The nightly job finished. Shall I archive its log?', ref: 'job:1' });
  assert.equal(w.sent.length, 2, 'setup: the report was sent after the question');
  await w.route({ text: 'yes', messageId: 70 });
  assert.deepEqual(w.started, [], 'a bare yes after the report started the older question');
  assert.match(w.sent.at(-1) ?? '', /Nothing was started/);
  await w.route({ text: 'yes', messageId: 71 });
  assert.deepEqual(w.started, ['POUR-4'], 'Kevin\'s yes to the fresh question');
});

test('BULLPEN-801: "ok POUR-4" days later or more than 30 minutes later starts nothing', async () => {
  const w = world();
  NOW = new Date('2026-12-18T17:00:00Z');
  await showQuestion(w, 'POUR-4');
  NOW = new Date('2026-12-24T17:00:00Z');
  await w.notifier.notify({ kind: 'conversation_reply', text: 'Here is how the queue looks today.' });
  assert.equal(w.sent.length, 2, 'setup: something else was said after the question');
  await w.route({ text: 'ok POUR-4', messageId: 70 });
  assert.deepEqual(w.started, [], '"ok POUR-4" answered a 6-day-old start question');
  const late = world();
  await showQuestion(late, 'POUR-4');
  NOW = new Date(NOW.getTime() + 31 * 60_000);
  await late.route({ text: 'yes', messageId: 71 });
  assert.deepEqual(late.started, [], 'a yes after the offer expired');
});
