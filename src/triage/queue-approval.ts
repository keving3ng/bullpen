import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { parseAskTap } from '../messaging/ask-buttons.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

/**
 * BULLPEN-211: Kevin's "add these to the queue" for tickets from outside. Without it an outside ticket ran only when
 * Kevin's own turn dispatched it by hand, which the concurrency brake refuses whenever its repo is busy, and the
 * heartbeat never starts it. With it, each ticket carries a `queue_approval` record of the text Kevin approved, and
 * refuseUnapprovedExternalTicket (approval.ts) lets the heartbeat and Leon's later turns start it at the normal pace,
 * with every other brake (holds, cap, pacer, dependencies, concurrency, protected-project start approval) applied.
 *
 * Only Kevin's own action records one, never Leon's tool input alone:
 *  - typed: Leon's add_to_queue tool in a turn Kevin typed (not a button tap, not a voice transcript);
 *  - tapped: Kevin's tap on the "Add to the queue" button of an offer code wrote (offer_queue), handled in code here.
 * Like a "Work it" tap, the record holds the fingerprint of the ticket's text as Kevin saw it: an edit to the title,
 * description or acceptance afterwards voids it, and the ticket needs his approval again.
 */

export const QUEUE_APPROVAL_KIND = 'queue_approval';
export const QUEUE_BUTTON_LABEL = 'Add to the queue';
export const QUEUE_DECLINE_LABEL = 'Not now';
/** The button that approves: option index 0 of an offer. */
const APPROVE_OPTION_INDEX = 0;

export type QueueApprovalVia = 'typed' | 'tap';
export interface QueuedTicket { id: string; fingerprint: string }

/** Records Kevin's approval of each ticket's text as fingerprinted. */
export function recordQueueApproval(db: DatabaseSync, redactor: Redactor, tickets: readonly QueuedTicket[], via: QueueApprovalVia, askEventId?: number): void {
  for (const ticket of tickets) {
    const payload = { fingerprint: ticket.fingerprint, via, ...(askEventId === undefined ? {} : { askEventId }) };
    appendEvent(db, redactor, { actor: 'kevin', kind: QUEUE_APPROVAL_KIND, ticket: ticket.id, payload });
  }
}

function queuedIn(raw: unknown): QueuedTicket[] | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(String(raw));
  } catch {
    return undefined;
  }
  if (typeof payload !== 'object' || payload === null) return undefined;
  const tickets = (payload as Record<string, unknown>)['queueTickets'];
  if (!Array.isArray(tickets) || tickets.length === 0) return undefined;
  const valid = tickets.every((entry: unknown) => typeof entry === 'object' && entry !== null
    && typeof (entry as Record<string, unknown>)['id'] === 'string' && typeof (entry as Record<string, unknown>)['fingerprint'] === 'string');
  return valid ? (tickets as QueuedTicket[]) : undefined;
}

/**
 * Kevin's tap on an offer's "Add to the queue" button approves exactly the offered tickets, each as it read when the
 * offer was written. Any other button or ask: nothing. Returns whether it recorded approvals.
 */
export function approveQueueOnTap(db: DatabaseSync, redactor: Redactor, data: string): boolean {
  const tap = parseAskTap(data);
  if (tap === undefined || tap.optionIndex !== APPROVE_OPTION_INDEX) return false;
  const row = db.prepare("SELECT payload FROM events WHERE id = ? AND kind = 'ask'").get(tap.eventId);
  const tickets = row === undefined ? undefined : queuedIn(row['payload']);
  if (tickets === undefined) return false;
  recordQueueApproval(db, redactor, tickets, 'tap', tap.eventId);
  return true;
}

/** True when Kevin approved this ticket for the queue with exactly this text fingerprint. */
export function isQueueApproved(db: DatabaseSync, ticket: Pick<WorkbenchTicket, 'id'>, fingerprint: string): boolean {
  const row = db
    .prepare(`SELECT 1 AS hit FROM events WHERE kind = ? AND actor = 'kevin' AND ticket = ?
      AND json_extract(payload, '$.fingerprint') = ? LIMIT 1`)
    .get(QUEUE_APPROVAL_KIND, ticket.id, fingerprint);
  return row !== undefined;
}
