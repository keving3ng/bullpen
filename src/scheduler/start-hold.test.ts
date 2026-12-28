import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { recordTicketStart } from '../store/ticket-starts.js';
import { START_UNAPPROVED_REASON } from '../ticket-starts.js';
import type { StartStatus } from '../ticket-starts.js';
import { checkDigest } from './self-start-rule.js';
import { startRefusalReason } from './start-hold.js';

const NOW = new Date();
const TICKET: WorkbenchTicket = {
  id: 'BULLPEN-900', projectId: 'bullpen', title: 'Align the report', description: 'd', acceptance: 'a', status: 'ready', version: 1, labels: [], priority: 2,
  createdBy: 'human', createdByAuthenticated: true, textEditedBy: 'human', textEditedByAuthenticated: true,
};

type Db = ReturnType<typeof openDatabase>;

const logged = (verdict: string, topic?: string) => (db: Db): void => {
  appendEvent(db, new Redactor(), { actor: 'start-check', kind: 'self_start_check', ticket: TICKET.id, payload: { digest: checkDigest(TICKET), verdict, ...(topic === undefined ? {} : { topic }) } });
};

test('BULLPEN-694: a refused start says which of a fixed rule, the check or a waiting Keg request held the ticket', () => {
  const cases: Array<[string, Partial<WorkbenchTicket>, StartStatus, ((db: Db) => void) | undefined, string]> = [
    ['fixed rule', { labels: ['money'] }, 'unasked', undefined, 'a fixed rule, a label asks Kevin first'],
    ['fixed rule over a verdict', { description: 'Run DROP TABLE runs.' }, 'unasked', logged('sensitive', 'money'), 'a fixed rule, the text names a destructive command'],
    ['outside the rule', { projectId: 'infra' }, 'unasked', undefined, 'a fixed rule, only Bullpen and Workbench tickets start by rule'],
    ['sensitive verdict', {}, 'unasked', logged('sensitive', 'approvals'), 'the start check answered sensitive (topic: approvals)'],
    ['unclear verdict', {}, 'unasked', logged('unclear'), 'the start check answered unclear'],
    ['failed check', {}, 'unasked', logged('failed'), 'the start check failed'],
    ['no check yet', {}, 'unasked', undefined, 'the start check has not answered'],
    ['verdict and a waiting request', {}, 'waiting', logged('sensitive', 'jonas'), 'the start check answered sensitive (topic: jonas)'],
    ['waiting request, never checked', {}, 'waiting', undefined, 'a start request is waiting at Keg'],
    ['request for an earlier text', {}, 'unasked', (db) => { logged('ordinary', 'none')(db); recordTicketStart(db, { id: 'r1', ticket: TICKET.id, fingerprint: 'old' }, NOW); }, 'a start request is waiting at Keg'],
    ['Keg unreadable', {}, 'unavailable', logged('ordinary', 'none'), 'the start request at Keg cannot be read'],
    ['nothing else holds it', {}, 'unasked', logged('ordinary', 'none'), 'fallback'],
  ];
  for (const [name, overrides, status, arrange, held] of cases) {
    const db = openDatabase(':memory:');
    arrange?.(db);
    assert.equal(startRefusalReason(db, { ...TICKET, ...overrides }, status, NOW, 'fallback'), `${START_UNAPPROVED_REASON}. Held by: ${held}`, name);
  }
});
