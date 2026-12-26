import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TicketState, WorkbenchTicket } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { isOpenTriageQuestion } from '../triage/tap.js';
import { queueView } from './decision-queue.js';
import { createNotifier } from './notifier.js';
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

test('BULLPEN-570: a start list leaves the queue once every ticket on it is finished', async () => {
  for (const [status, left] of [['ready', 1], ['done', 0]] as const) {
    const { notifier, run, waiting } = harness();
    await notifier.notify({ kind: 'approval_request', text: 'Held:\nstart APP-1 (Fix it)', ref: 'start-list:app' });
    await run(status);
    assert.equal(waiting(), left, status);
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
