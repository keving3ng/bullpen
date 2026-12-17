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
 * BULLPEN-211: Kevin's "add them to the queue" in his own typed or tapped turn is the same approval, stored per ticket
 * as a `queue_approval` event (recordQueueApproval), so the heartbeat starts the ticket at its normal pace.
 */

export const EXTERNAL_UNAPPROVED_REASON = 'ticket came from outside and Kevin has not approved it as it reads now';

type TicketText = Pick<WorkbenchTicket, 'title' | 'description' | 'acceptance'>;

/** Fingerprint of the text a coordinator would work from. */
export function ticketFingerprint(ticket: TicketText): string {
  return createHash('sha256').update(JSON.stringify([ticket.title, ticket.description, ticket.acceptance])).digest('hex');
}

function isApprovedByKevin(db: DatabaseSync, ticket: WorkbenchTicket): boolean {
  const row = db
    .prepare(`SELECT 1 AS hit FROM events WHERE kind IN ('triage_answer', 'queue_approval') AND actor = 'kevin' AND ticket = ?
      AND json_extract(payload, '$.result') = 'ready' AND json_extract(payload, '$.fingerprint') = ? LIMIT 1`)
    .get(ticket.id, ticketFingerprint(ticket));
  return row !== undefined;
}

/**
 * BULLPEN-211: records Kevin's approval of `ticket` as it reads now. Only for a turn the caller checked is Kevin's own
 * typed or tapped message (never a transcript, a heartbeat or a job); `messageId` is that message.
 */
export function recordQueueApproval(db: DatabaseSync, redactor: Redactor, ticket: WorkbenchTicket, messageId: number): void {
  appendEvent(db, redactor, {
    actor: 'kevin',
    kind: 'queue_approval',
    ticket: ticket.id,
    payload: { result: 'ready', fingerprint: ticketFingerprint(ticket), version: ticket.version, messageId },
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
