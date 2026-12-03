import type { DatabaseSync } from 'node:sqlite';

/**
 * Per-ticket holds (BULLPEN-37): Kevin's "hold on X" kept in Bullpen's database, not in Leon's notes.
 * A hold with `untilIso` expires at that instant; one without lasts until released. Reads ignore
 * expired rows and never delete them; setting or releasing a hold replaces or removes the row.
 */

export type HoldActor = 'kevin' | 'leon';

export interface TicketHold {
  ticket: string;
  reason: string;
  setBy: HoldActor;
  setAt: string;
  /** ISO instant the hold ends; undefined: until released. */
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

/** Inserts the hold, or replaces the ticket's existing one (reason, setter and until all change). */
export function upsertHold(db: DatabaseSync, hold: TicketHold): void {
  db.prepare('INSERT OR REPLACE INTO ticket_holds (ticket, reason, set_by, set_at, until_iso) VALUES (?, ?, ?, ?, ?)')
    .run(hold.ticket, hold.reason, hold.setBy, hold.setAt, hold.untilIso ?? null);
}

/** Removes the ticket's hold row (active or expired). Returns the hold that was active at `now`, if any. */
export function deleteHold(db: DatabaseSync, ticket: string, now: Date): TicketHold | undefined {
  const active = activeHold(db, ticket, now);
  db.prepare('DELETE FROM ticket_holds WHERE ticket = ?').run(ticket);
  return active;
}

/** The ticket's hold if it is in force at `now` (no until, or until strictly later than now). */
export function activeHold(db: DatabaseSync, ticket: string, now: Date): TicketHold | undefined {
  const row = db
    .prepare('SELECT * FROM ticket_holds WHERE ticket = ? AND (until_iso IS NULL OR until_iso > ?)')
    .get(ticket, now.toISOString());
  return row === undefined ? undefined : toHold(row);
}

/** Every hold in force at `now`, by ticket id. */
export function listActiveHolds(db: DatabaseSync, now: Date): TicketHold[] {
  const rows = db
    .prepare('SELECT * FROM ticket_holds WHERE until_iso IS NULL OR until_iso > ? ORDER BY ticket ASC')
    .all(now.toISOString());
  return rows.map(toHold);
}
