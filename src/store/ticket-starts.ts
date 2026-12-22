import type { DatabaseSync } from 'node:sqlite';

/**
 * The keg-stamper start requests Bullpen made (BULLPEN-74). A row names the request to read from Keg; it is never an
 * approval by itself. A row is closed once nothing more can come of it: superseded, or denied and the denial applied.
 */
export interface TicketStartRow {
  id: string;
  ticket: string;
  fingerprint: string;
}

function rowOf(row: Record<string, unknown>): TicketStartRow {
  return { id: String(row['id']), ticket: String(row['ticket']), fingerprint: String(row['fingerprint']) };
}

export function recordTicketStart(db: DatabaseSync, start: TicketStartRow, now: Date): void {
  db.prepare('INSERT INTO ticket_starts (id, ticket, fingerprint, requested_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
    .run(start.id, start.ticket, start.fingerprint, now.toISOString());
}

export function isTicketStartRecorded(db: DatabaseSync, id: string): boolean {
  return db.prepare('SELECT 1 AS hit FROM ticket_starts WHERE id = ?').get(id) !== undefined;
}

/** The open request for this ticket with this text, newest first. */
export function findOpenTicketStart(db: DatabaseSync, ticket: string, fingerprint: string): TicketStartRow | undefined {
  const row = db
    .prepare('SELECT id, ticket, fingerprint FROM ticket_starts WHERE ticket = ? AND fingerprint = ? AND closed_at IS NULL ORDER BY rowid DESC LIMIT 1')
    .get(ticket, fingerprint);
  return row === undefined ? undefined : rowOf(row);
}

/** Whether any request for this ticket is open, at any text (a request for an earlier text still counts). */
export function hasOpenTicketStart(db: DatabaseSync, ticket: string): boolean {
  return db.prepare('SELECT 1 AS hit FROM ticket_starts WHERE ticket = ? AND closed_at IS NULL LIMIT 1').get(ticket) !== undefined;
}

/** Requests whose answer Bullpen has not acted on yet: open and not known to be approved. */
export function listUnansweredTicketStarts(db: DatabaseSync): TicketStartRow[] {
  return db.prepare('SELECT id, ticket, fingerprint FROM ticket_starts WHERE closed_at IS NULL AND approved_seen = 0 ORDER BY rowid').all().map(rowOf);
}

/** Stops polling an approved request. Its approval is still read from Keg before every start. */
export function markTicketStartApproved(db: DatabaseSync, id: string): void {
  db.prepare('UPDATE ticket_starts SET approved_seen = 1 WHERE id = ?').run(id);
}

export function closeTicketStart(db: DatabaseSync, id: string, now: Date): void {
  db.prepare('UPDATE ticket_starts SET closed_at = ? WHERE id = ? AND closed_at IS NULL').run(now.toISOString(), id);
}
