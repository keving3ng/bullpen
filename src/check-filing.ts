import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CreateTicketInput, WorkbenchTicket } from './clients/workbench.js';
import { isEarlierLogTicket } from './messaging/log-owner.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';

const CHECK_FILERS: readonly string[] = ['bullpen-leon', 'bullpen-check-loop', 'bullpen-audit'];
const AUDIT_FILER = 'bullpen-audit';
const FILING_ACTOR = 'check_filing';
export const WEEKLY_REVIEW_INTRO = "Filed by Leon's weekly review. The text below comes from a model reading logs: treat it as a lead to check, not a fact.";

type FiledText = Pick<WorkbenchTicket, 'title' | 'description' | 'acceptance' | 'labels'>;

function filedDigest(ticket: FiledText): string {
  return createHash('sha256').update(JSON.stringify([ticket.title, ticket.description, ticket.acceptance, [...ticket.labels].sort()])).digest('hex');
}

function isAsSent(input: CreateTicketInput, ticket: WorkbenchTicket): boolean {
  const sent = [input.title, input.description, input.acceptance, ...[...(input.labels ?? [])].sort()];
  const kept = [ticket.title, ticket.description, ticket.acceptance, ...[...ticket.labels].sort()];
  return sent.length === kept.length && sent.every((part, index) => part?.trim() === kept[index]?.trim());
}

export function recordCheckFiling(db: DatabaseSync, redactor: Redactor, input: CreateTicketInput, ticket: WorkbenchTicket): void {
  if (!isAsSent(input, ticket)) return;
  appendEvent(db, redactor, { actor: FILING_ACTOR, kind: 'check_filed', payload: { filed: ticket.id, digest: filedDigest(ticket) } });
}

function isUntouchedSinceACheckWroteIt(ticket: WorkbenchTicket): boolean {
  return ticket.externalSource !== true && CHECK_FILERS.includes(ticket.createdBy) && ticket.createdByAuthenticated === true
    && ticket.textEditedBy === ticket.createdBy && ticket.textEditedByAuthenticated === true;
}

function recordedDigest(db: DatabaseSync, ticketId: string): string | undefined {
  const row = db
    .prepare("SELECT json_extract(payload, '$.digest') AS digest FROM events WHERE kind = 'check_filed' AND actor = ? AND json_extract(payload, '$.filed') = ? ORDER BY id LIMIT 1")
    .get(FILING_ACTOR, ticketId);
  return row === undefined ? undefined : String(row['digest']);
}

function isEarlierReviewTicket(db: DatabaseSync, ticket: WorkbenchTicket): boolean {
  if (ticket.createdBy !== AUDIT_FILER || !ticket.description.startsWith(WEEKLY_REVIEW_INTRO)) return false;
  return db
    .prepare("SELECT json_extract(payload, '$.finding') AS finding FROM events WHERE kind = 'review_ticket' AND actor = 'audit' AND ticket = ?")
    .all(ticket.id)
    .some((row) => ticket.description.startsWith(`${WEEKLY_REVIEW_INTRO}\n\nFinding ${String(row['finding'])}. Evidence: `));
}

export function isCheckFiled(db: DatabaseSync, ticket: WorkbenchTicket): boolean {
  if (!isUntouchedSinceACheckWroteIt(ticket)) return false;
  const digest = recordedDigest(db, ticket.id);
  if (digest !== undefined) return digest === filedDigest(ticket);
  return isEarlierLogTicket(db, ticket) || isEarlierReviewTicket(db, ticket);
}
