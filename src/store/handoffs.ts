import type { DatabaseSync } from 'node:sqlite';

export type HandoffSetter = 'kevin' | 'leon' | 'coordinator';
export type HandoffEnd = 'closed' | 'reported' | 'label_removed';

export interface Handoff {
  ticket: string;
  title: string;
  setBy: HandoffSetter;
  setAt: string;
  why: string;
  brief: string;
  endedAt?: string;
  endedReason?: HandoffEnd;
}

function toHandoff(row: Record<string, unknown>): Handoff {
  return {
    ticket: String(row['ticket']),
    title: String(row['title']),
    setBy: String(row['set_by']) as HandoffSetter,
    setAt: String(row['set_at']),
    why: String(row['why']),
    brief: String(row['brief']),
    ...(row['ended_at'] === null ? {} : { endedAt: String(row['ended_at']), endedReason: String(row['ended_reason']) as HandoffEnd }),
  };
}

export function saveHandoff(db: DatabaseSync, handoff: Omit<Handoff, 'endedAt' | 'endedReason'>): void {
  db.prepare('INSERT OR REPLACE INTO handoffs (ticket, title, set_by, set_at, why, brief, ended_at, ended_reason) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)')
    .run(handoff.ticket, handoff.title, handoff.setBy, handoff.setAt, handoff.why, handoff.brief);
}

export function dropHandoff(db: DatabaseSync, ticket: string): void {
  db.prepare('DELETE FROM handoffs WHERE ticket = ?').run(ticket);
}

export function endHandoff(db: DatabaseSync, ticket: string, reason: HandoffEnd, now: Date): void {
  db.prepare('UPDATE handoffs SET ended_at = ?, ended_reason = ? WHERE ticket = ? AND ended_at IS NULL').run(now.toISOString(), reason, ticket);
}

export function openHandoffs(db: DatabaseSync): Handoff[] {
  return db.prepare('SELECT * FROM handoffs WHERE ended_at IS NULL ORDER BY set_at, ticket').all().map(toHandoff);
}

export function endedHandoffsSince(db: DatabaseSync, since: Date): Handoff[] {
  return db.prepare('SELECT * FROM handoffs WHERE ended_at >= ? ORDER BY ended_at DESC').all(since.toISOString()).map(toHandoff);
}
