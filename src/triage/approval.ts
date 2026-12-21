import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { creatorNameBelievable } from '../creator-auth.js';
import type { AuthCutover } from '../creator-auth.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { hasExternalProvenance } from './provenance.js';

/**
 * BULLPEN-69: tickets can be created straight in Ready, so being Ready no longer means that triage saw the ticket.
 * A Ready ticket with external provenance (provenance.ts) is started without Kevin only after he approved it: his
 * "Work it" tap, from Bullpen's own `triage_answer` record (never from a comment or the ticket's status).
 * The approval is bound to the ticket's text, not its version: claims and releases bump the version, while an edit
 * to the title, description or acceptance voids the approval. A record without a fingerprint approves nothing.
 * BULLPEN-211: Kevin may also approve a Ready ticket from outside in his own conversation ("add it to the queue",
 * typed or tapped, never a transcript): Leon's add_to_queue records an `outside_approval` event, bound the same way.
 */

export const EXTERNAL_UNAPPROVED_REASON = 'ticket came from outside and Kevin has not approved it as it reads now';

type TicketText = Pick<WorkbenchTicket, 'title' | 'description' | 'acceptance'>;

/** Fingerprint of the text a coordinator would work from. */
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

/**
 * BULLPEN-211: records Kevin's approval of a ticket from outside as it reads now. Only for a turn Kevin started by
 * typing or tapping (the caller checks the turn's origin, never tool input). `via` says which.
 */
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

/** Outside content is external whoever filed it; a creator Kevin configured as trusted counts like a built-in one. */
export function isFromOutside(ticket: WorkbenchTicket, cutover: AuthCutover, extraTrustedCreators: readonly string[]): boolean {
  if (ticket.externalSource === true) return true;
  if (extraTrustedCreators.includes(ticket.createdBy) && creatorNameBelievable(ticket, cutover)) return false;
  return hasExternalProvenance(ticket, cutover);
}

/**
 * For dispatches Kevin did not start himself. `extraTrustedCreators` is BULLPEN_SELF_TRUSTED_CREATORS: creators he
 * trusts for Bullpen's own tickets are trusted for every project. Returns the refusal reason, or undefined.
 */
export function refuseUnapprovedExternalTicket(
  db: DatabaseSync, ticket: WorkbenchTicket, cutover: AuthCutover, extraTrustedCreators: readonly string[],
): string | undefined {
  if (!isFromOutside(ticket, cutover, extraTrustedCreators) || isApprovedByKevin(db, ticket)) return undefined;
  return EXTERNAL_UNAPPROVED_REASON;
}
