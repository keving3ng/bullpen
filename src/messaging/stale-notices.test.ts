import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TicketState, WorkbenchTicket } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { ticketFingerprint } from '../triage/approval.js';
import { isOpenTriageQuestion } from '../triage/tap.js';
import { queueView } from './decision-queue.js';
import { createNotifier } from './notifier.js';
import { refreshStaleNotices } from './stale-notices.js';

const NOW = new Date('2026-12-26T16:00:00Z');
const TICKET: WorkbenchTicket = { id: 'APP-1', projectId: 'app', title: 'Fix it', description: 'Broken', acceptance: 'Works', status: 'ready', version: 1, labels: [], priority: 1, createdBy: 'worker' };
const START_REF = `start-APP-1-${ticketFingerprint(TICKET)}`;

function harness() {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const notifier = createNotifier({ db, redactor, tz: 'UTC', now: () => NOW, send: async () => [90], decisionQueue: true, newsletter: true, topicReady: async () => true });
  const run = (status: string, changed: Partial<WorkbenchTicket> = {}) => refreshStaleNotices({
    db, redactor, notifier, now: () => NOW,
    askMatches: (ticket, fingerprint) => ticketFingerprint(ticket) === fingerprint,
    ticketState: async () => ({ ticket: { ...TICKET, status, ...changed } }) as TicketState,
  });
  const waiting = () => queueView(db, NOW).waiting.length;
  return { db, redactor, notifier, run, waiting };
}

test('a start ask leaves the queue once its ticket is finished, started or reworded, and stays while it is ready', async () => {
  const cases = [['ready', {}, 1], ['blocked', {}, 1], ['done', {}, 0], ['cancelled', {}, 0], ['in_progress', {}, 1], ['ready', { description: 'Other' }, 0]] as const;
  for (const [status, changed, left] of cases) {
    const { notifier, run, waiting } = harness();
    await notifier.notify({ kind: 'approval_request', text: 'To start it, type: start APP-1', ref: START_REF });
    await run(status, changed);
    assert.equal(waiting(), left, status);
  }
});

test('a triage question leaves the queue once its ticket is no longer blocked, and a late tap finds it closed', async () => {
  const { db, redactor, notifier, run, waiting } = harness();
  const eventId = appendEvent(db, redactor, { actor: 'triage', kind: 'triage', ticket: 'APP-1', payload: { action: 'blocked', question: 'Which one?', options: ['A', 'B'] } });
  await notifier.notify({ kind: 'question', text: 'Which one?', ref: `triage:${eventId}` });
  assert.deepEqual(await run('blocked'), []);
  assert.equal(waiting(), 1);
  assert.deepEqual(await run('done'), [`triage:${eventId}`]);
  assert.equal(waiting(), 0);
  assert.equal(isOpenTriageQuestion(db, { eventId, ticket: 'APP-1' }), false);
});
