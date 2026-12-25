import type { DatabaseSync } from 'node:sqlite';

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

export function findOpenTicketStart(db: DatabaseSync, ticket: string, fingerprint: string): TicketStartRow | undefined {
  const row = db
    .prepare('SELECT id, ticket, fingerprint FROM ticket_starts WHERE ticket = ? AND fingerprint = ? AND closed_at IS NULL ORDER BY rowid DESC LIMIT 1')
    .get(ticket, fingerprint);
  return row === undefined ? undefined : rowOf(row);
}

export function hasUnansweredTicketStart(db: DatabaseSync, ticket: string): boolean {
  return db.prepare('SELECT 1 AS hit FROM ticket_starts WHERE ticket = ? AND closed_at IS NULL AND approved_seen = 0 LIMIT 1').get(ticket) !== undefined;
}

export function listUnansweredTicketStarts(db: DatabaseSync): TicketStartRow[] {
  return db.prepare('SELECT id, ticket, fingerprint FROM ticket_starts WHERE closed_at IS NULL AND approved_seen = 0 ORDER BY rowid').all().map(rowOf);
}

export function markTicketStartApproved(db: DatabaseSync, id: string): void {
  db.prepare('UPDATE ticket_starts SET approved_seen = 1 WHERE id = ?').run(id);
}

export function closeTicketStart(db: DatabaseSync, id: string, now: Date): void {
  db.prepare('UPDATE ticket_starts SET closed_at = ? WHERE id = ? AND closed_at IS NULL').run(now.toISOString(), id);
}
