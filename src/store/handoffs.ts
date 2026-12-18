import type { DatabaseSync } from 'node:sqlite';

/**
 * BULLPEN-176: tickets handed off to Kevin's foreground (laptop) agent, with their ready-to-paste briefs. The Workbench
 * label (src/handoff-label.ts) keeps a ticket from being dispatched; these rows are only Kevin's hand-off list.
 */

export type HandoffSetter = 'kevin' | 'leon' | 'coordinator' | 'migration';
/** Why a hand-off left the list: the ticket was closed, someone outside Bullpen commented, or the label came off. */
export type HandoffEnd = 'closed' | 'reported' | 'label_removed';

export interface Handoff {
  ticket: string;
  setBy: HandoffSetter;
  setAt: string;
  why: string;
  brief: string;
  endedAt?: string;
  endedReason?: HandoffEnd;
}

function toHandoff(row: Record<string, unknown>): Handoff {
  const handoff: Handoff = {
    ticket: String(row['ticket']),
    setBy: String(row['set_by']) as HandoffSetter,
    setAt: String(row['set_at']),
    why: String(row['why']),
    brief: String(row['brief']),
  };
  if (typeof row['ended_at'] === 'string') handoff.endedAt = row['ended_at'];
  if (typeof row['ended_reason'] === 'string') handoff.endedReason = row['ended_reason'] as HandoffEnd;
  return handoff;
}

/** Records (or renews) the ticket's hand-off; a renewed one is listed again. */
export function upsertHandoff(db: DatabaseSync, handoff: Omit<Handoff, 'endedAt' | 'endedReason'>): void {
  db.prepare('INSERT OR REPLACE INTO handoffs (ticket, set_by, set_at, why, brief, ended_at, ended_reason) VALUES (?, ?, ?, ?, ?, NULL, NULL)')
    .run(handoff.ticket, handoff.setBy, handoff.setAt, handoff.why, handoff.brief);
}

export function endHandoff(db: DatabaseSync, ticket: string, reason: HandoffEnd, now: Date): void {
  db.prepare('UPDATE handoffs SET ended_at = ?, ended_reason = ? WHERE ticket = ? AND ended_at IS NULL').run(now.toISOString(), reason, ticket);
}

export function getHandoff(db: DatabaseSync, ticket: string): Handoff | undefined {
  const row = db.prepare('SELECT * FROM handoffs WHERE ticket = ?').get(ticket);
  return row === undefined ? undefined : toHandoff(row);
}

/** Hand-offs still on Kevin's list, oldest first. */
export function openHandoffs(db: DatabaseSync): Handoff[] {
  return db.prepare('SELECT * FROM handoffs WHERE ended_at IS NULL ORDER BY set_at, ticket').all().map(toHandoff);
}

/** Hand-offs that left the list since `since`, newest first. */
export function endedHandoffsSince(db: DatabaseSync, since: Date): Handoff[] {
  return db.prepare('SELECT * FROM handoffs WHERE ended_at >= ? ORDER BY ended_at DESC').all(since.toISOString()).map(toHandoff);
}
