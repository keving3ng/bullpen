import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { hasUnansweredTicketStart } from '../store/ticket-starts.js';
import { START_UNAPPROVED_REASON } from '../ticket-starts.js';
import type { StartStatus } from '../ticket-starts.js';
import { checkFailedRecently, fixedRuleHolding, recordedCheck } from './self-start-rule.js';

export const CHECK_FAILED_HOLD = 'the start check failed';

function verdictHold(db: DatabaseSync, ticket: WorkbenchTicket, now: Date): string | undefined {
  const check = recordedCheck(db, ticket);
  if (check === undefined) return checkFailedRecently(db, ticket, now) ? CHECK_FAILED_HOLD : undefined;
  if (check.verdict === 'ordinary') return undefined;
  return `the start check answered ${check.verdict}${check.topic === undefined ? '' : ` (topic: ${check.topic})`}`;
}

function kegHold(db: DatabaseSync, ticket: WorkbenchTicket, status: StartStatus): string | undefined {
  if (status === 'unavailable') return 'the start request at Keg cannot be read';
  return status === 'waiting' || hasUnansweredTicketStart(db, ticket.id) ? 'a start request is waiting at Keg' : undefined;
}

function holdOf(db: DatabaseSync, ticket: WorkbenchTicket, status: StartStatus, now: Date, otherwise: string): string {
  const fixed = fixedRuleHolding(db, ticket);
  if (fixed !== undefined) return `a fixed rule, ${fixed}`;
  const known = verdictHold(db, ticket, now) ?? kegHold(db, ticket, status);
  if (known !== undefined) return known;
  return recordedCheck(db, ticket) === undefined ? 'the start check has not answered' : otherwise;
}

export function startRefusalReason(db: DatabaseSync, ticket: WorkbenchTicket, status: StartStatus, now: Date, otherwise: string): string {
  return `${START_UNAPPROVED_REASON}. Held by: ${holdOf(db, ticket, status, now, otherwise)}`;
}
