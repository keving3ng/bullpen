import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { checkFailedRecently, fixedRuleHolding, recordedCheck } from './self-start-rule.js';

export const CHECK_FAILED_HOLD = 'the start check failed';

function verdictHold(db: DatabaseSync, ticket: WorkbenchTicket, now: Date): string | undefined {
  const check = recordedCheck(db, ticket);
  if (check === undefined) return checkFailedRecently(db, ticket, now) ? CHECK_FAILED_HOLD : undefined;
  if (check.verdict === 'ordinary') return undefined;
  return `the start check answered ${check.verdict}${check.topic === undefined ? '' : ` (topic: ${check.topic})`}`;
}

function kegHold(status: string): string | undefined {
  return status === 'unavailable' ? 'the start request at Keg cannot be read' : undefined;
}

export function startHeldBy(db: DatabaseSync, ticket: WorkbenchTicket, status: string, now: Date, otherwise: string): string {
  const fixed = fixedRuleHolding(db, ticket);
  if (fixed !== undefined) return `Held by: a fixed rule, ${fixed}`;
  const known = verdictHold(db, ticket, now) ?? kegHold(status);
  if (known !== undefined) return `Held by: ${known}`;
  return `Held by: ${recordedCheck(db, ticket) === undefined ? 'the start check has not answered' : otherwise}`;
}

