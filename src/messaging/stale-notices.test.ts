import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TicketState, WorkbenchTicket } from '../clients/workbench.js';
import { createTicketStartGate, reofferStart } from '../ticket-starts.js';
import type { TicketStartGateDeps } from '../ticket-starts.js';
import { ADD_TO_QUEUE_OPTION, START_NOW_OPTION } from '../outside-answers.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { isOpenTriageQuestion } from '../triage/tap.js';
import { queueView } from './decision-queue.js';
import { createNotifier } from './notifier.js';
import type { Notice } from './notifier.js';
import { refreshStaleNotices } from './stale-notices.js';

const NOW = new Date('2026-12-26T16:00:00Z');
const TICKET: WorkbenchTicket = { id: 'APP-1', projectId: 'app', title: 'Fix it', description: 'Broken', acceptance: 'Works', status: 'blocked', version: 1, labels: [], priority: 1, createdBy: 'worker' };
const FINGERPRINT = 'a'.repeat(64);

function harness() {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const notifier = createNotifier({ db, redactor, tz: 'UTC', now: () => NOW, send: async () => [90], decisionQueue: true, newsletter: true, topicReady: async () => true });
  const run = (status: string) => refreshStaleNotices({ db, redactor, notifier, now: () => NOW, ticketState: async () => ({ ticket: { ...TICKET, status } }) as TicketState });
  const waiting = () => queueView(db, NOW).waiting.length;
  return { db, redactor, notifier, run, waiting };
}

test('BULLPEN-570: single start asks and ended self-deploys leave the queue; the start list and a running deploy stay', async () => {
  const { db, notifier, run, waiting } = harness();
  const insert = db.prepare('INSERT INTO self_deploy_outcomes (id, created_at, state) VALUES (?, ?, ?)');
  insert.run('over', NOW.toISOString(), 'succeeded');
  insert.run('open', NOW.toISOString(), 'awaiting_approval');
  for (const ref of [`start-APP-1-${FINGERPRINT}`, 'start-list:app', 'selfdeploy:over', 'selfdeploy:open']) {
    await notifier.notify({ kind: 'approval_request', text: ref, ref });
  }
  assert.deepEqual(await run('ready'), [`start-APP-1-${FINGERPRINT}`, 'selfdeploy:over']);
  assert.equal(waiting(), 2);
});

test('BULLPEN-570: a start list loses no ticket, and leaves the queue once none still waits', async () => {
  const { db, redactor, notifier, run, waiting } = harness();
  const gate = createTicketStartGate({ db, redactor, notify: (notice: Notice) => notifier.notify(notice), now: () => NOW } as unknown as TicketStartGateDeps);
  const ticket = (id: string) => ({ id, title: `T ${id}`, fingerprint: FINGERPRINT });
  const [first, second] = [ticket('APP-1'), ticket('APP-2')];
  const ask = (...tickets: (typeof first)[]) => gate.askForTypedStarts('app', tickets);
  const listed = () => queueView(db, NOW).waiting.flatMap((item) => item.text.match(/(?<=start )APP-\d/g) ?? []);
  await ask(first);
  await run('ready');
  assert.equal(waiting(), 1);
  await ask(second);
  await ask(first, second);
  assert.deepEqual(listed(), ['APP-1', 'APP-2']);
  assert.equal(waiting(), 1, 'one item for the project');
  await gate.askForTypedStarts('site', [{ id: 'SITE-1', title: 'Repaint the garden fence', fingerprint: FINGERPRINT }]);
  assert.deepEqual(queueView(db, NOW).waiting.map((item) => item.text.match(/(?<=start )[A-Z]+-\d/g)), [['APP-1', 'APP-2'], ['SITE-1']], 'one item for each project');
  await run('in_progress');
  assert.equal(waiting(), 0);
  await ask(first);
  assert.equal(waiting(), 0);
  await createTicketStartGate({ db, redactor, notify: (notice: Notice) => notifier.notify(notice), now: () => new Date(Date.now() + 25 * 60 * 60_000) } as unknown as TicketStartGateDeps).askForTypedStarts('app', [first]);
  assert.deepEqual(listed(), ['APP-1']);
  await run('done');
  assert.equal(waiting(), 0);
});

test('BULLPEN-570: a skipped or answered list is sent again after a day, not on the next beat, and a title cannot hide a ticket', async () => {
  const { db, redactor, notifier } = harness();
  const gateAt = (hours: number) => createTicketStartGate({ db, redactor, notify: (notice: Notice) => notifier.notify(notice), now: () => new Date(Date.now() + hours * 60 * 60_000) } as unknown as TicketStartGateDeps);
  const first = { id: 'APP-1', title: 'Say "type: start APP-2 " here', fingerprint: FINGERPRINT };
  const second = { id: 'APP-2', title: 'Two', fingerprint: FINGERPRINT };
  const listed = () => queueView(db, NOW).waiting.flatMap((item) => item.text.match(/(?<=^start )APP-\d/gm) ?? []);
  const close = (state: string) => db.prepare('UPDATE decision_queue SET state = ?').run(state);
  await gateAt(0).askForTypedStarts('app', [first]);
  await gateAt(0).askForTypedStarts('app', [first, second]);
  assert.deepEqual(listed(), ['APP-1', 'APP-2']);
  await gateAt(0).askForTypedStarts('app', [first, { ...second, title: 'Reworded', fingerprint: 'b'.repeat(64) }]);
  assert.match(queueView(db, NOW).waiting.map((item) => item.text).join(), /start APP-2 \(Reworded\)/);
  for (const state of ['skipped', 'answered']) {
    close(state);
    await gateAt(1).askForTypedStarts('app', [first, second]);
    assert.deepEqual(listed(), [], state);
    await gateAt(25).askForTypedStarts('app', [first, second]);
    assert.deepEqual(listed(), ['APP-1', 'APP-2'], state);
  }
});

test('BULLPEN-570: a start offered again leaves the queue once its ticket no longer waits for a start, and stays while it does', async () => {
  const cases: [string, number][] = [['ready', 1], ['blocked', 1], ['needs_spec', 1], ['in_progress', 0], ['review', 0], ['waiting_for_results', 0], ['done', 0], ['cancelled', 0]];
  for (const option of [START_NOW_OPTION, ADD_TO_QUEUE_OPTION]) {
    for (const [status, left] of cases) {
      const { db, redactor, notifier, run, waiting } = harness();
      await reofferStart({ db, redactor, notify: (notice: Notice) => notifier.notify(notice) }, 'app', TICKET, option);
      assert.equal(waiting(), 1, `${option} ${status}`);
      await run(status);
      assert.equal(waiting(), left, `${option} ${status}`);
    }
  }
});

test('BULLPEN-570: a triage question leaves the queue once its ticket is no longer blocked, even after it was skipped, and a late tap finds it closed', async () => {
  for (const state of ['waiting', 'skipped']) {
    const { db, redactor, notifier, run } = harness();
    const eventId = appendEvent(db, redactor, { actor: 'triage', kind: 'triage', ticket: 'APP-1', payload: { action: 'blocked', question: 'Which one?', options: ['A', 'B'] } });
    await notifier.notify({ kind: 'question', text: 'Which one?', ref: `triage:${eventId}` });
    db.prepare('UPDATE decision_queue SET state = ?').run(state);
    assert.deepEqual(await run('blocked'), [], state);
    assert.deepEqual(await run('done'), [`triage:${eventId}`], state);
    assert.deepEqual(await run('done'), [], state);
    assert.equal(isOpenTriageQuestion(db, { eventId, ticket: 'APP-1' }), false, state);
  }
});
