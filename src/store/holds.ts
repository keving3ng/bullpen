import type { DatabaseSync } from 'node:sqlite';

export type HoldActor = 'kevin' | 'leon';

export interface TicketHold {
  ticket: string;
  reason: string;
  setBy: HoldActor;
  setAt: string;
  untilIso: string | undefined;
}

function toActor(value: unknown): HoldActor {
  return value === 'leon' ? 'leon' : 'kevin';
}

function toHold(row: Record<string, unknown>): TicketHold {
  const until = row['until_iso'];
  return {
    ticket: String(row['ticket']),
    reason: String(row['reason']),
    setBy: toActor(row['set_by']),
    setAt: String(row['set_at']),
    untilIso: typeof until === 'string' ? until : undefined,
  };
}

export function upsertHold(db: DatabaseSync, hold: TicketHold): void {
  db.prepare('INSERT OR REPLACE INTO ticket_holds (ticket, reason, set_by, set_at, until_iso) VALUES (?, ?, ?, ?, ?)')
    .run(hold.ticket, hold.reason, hold.setBy, hold.setAt, hold.untilIso ?? null);
}

export function deleteHold(db: DatabaseSync, ticket: string, now: Date): TicketHold | undefined {
  const active = activeHold(db, ticket, now);
  db.prepare('DELETE FROM ticket_holds WHERE ticket = ?').run(ticket);
  return active;
}

export function activeHold(db: DatabaseSync, ticket: string, now: Date): TicketHold | undefined {
  const row = db
    .prepare('SELECT * FROM ticket_holds WHERE ticket = ? AND (until_iso IS NULL OR until_iso > ?)')
    .get(ticket, now.toISOString());
  return row === undefined ? undefined : toHold(row);
}

export function listActiveHolds(db: DatabaseSync, now: Date): TicketHold[] {
  const rows = db
    .prepare('SELECT * FROM ticket_holds WHERE until_iso IS NULL OR until_iso > ? ORDER BY ticket ASC')
    .all(now.toISOString());
  return rows.map(toHold);
}
