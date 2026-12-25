import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { creatorNameBelievable } from '../creator-auth.js';
import type { AuthCutover } from '../creator-auth.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { hasExternalProvenance } from './provenance.js';

export const EXTERNAL_UNAPPROVED_REASON = 'ticket came from outside and Kevin has not approved it as it reads now';

type TicketText = Pick<WorkbenchTicket, 'title' | 'description' | 'acceptance'>;

export function ticketFingerprint(ticket: TicketText): string {
  return createHash('sha256').update(JSON.stringify([ticket.title, ticket.description, ticket.acceptance])).digest('hex');
}

const KEVIN_ACTOR = 'kevin';

function isApprovedByKevin(db: DatabaseSync, ticket: WorkbenchTicket): boolean {
  const row = db
    .prepare(`SELECT 1 AS hit FROM events WHERE actor = 'kevin' AND ticket = ? AND json_extract(payload, '$.fingerprint') = ?
      AND ((kind = 'triage_answer' AND json_extract(payload, '$.result') = 'ready') OR kind = 'outside_approval') LIMIT 1`)
    .get(ticket.id, ticketFingerprint(ticket));
  return row !== undefined;
}

export function recordOutsideApproval(
  db: DatabaseSync, redactor: Redactor, ticket: WorkbenchTicket, approval: { via: 'typed' | 'tap'; messageId: number },
): void {
  appendEvent(db, redactor, {
    actor: KEVIN_ACTOR,
    kind: 'outside_approval',
    ticket: ticket.id,
    payload: { ticket: ticket.id, version: ticket.version, fingerprint: ticketFingerprint(ticket), via: approval.via, messageId: approval.messageId },
  });
}

export function isFromOutside(ticket: WorkbenchTicket, cutover: AuthCutover, extraTrustedCreators: readonly string[]): boolean {
  if (ticket.externalSource === true) return true;
  if (extraTrustedCreators.includes(ticket.createdBy) && creatorNameBelievable(ticket, cutover)) return false;
  return hasExternalProvenance(ticket, cutover);
}

export function refuseUnapprovedExternalTicket(
  db: DatabaseSync, ticket: WorkbenchTicket, cutover: AuthCutover, extraTrustedCreators: readonly string[],
): string | undefined {
  if (!isFromOutside(ticket, cutover, extraTrustedCreators) || isApprovedByKevin(db, ticket)) return undefined;
  return EXTERNAL_UNAPPROVED_REASON;
}
