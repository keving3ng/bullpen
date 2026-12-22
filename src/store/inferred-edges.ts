import type { DatabaseSync } from 'node:sqlite';

/** BULLPEN-318: one ordering edge Bullpen inferred (table inferred_edges); upper-case ticket ids. */
export interface InferredEdgeRow {
  ticket: string;
  waitsOn: string;
  reason: string;
}

export function inferredEdgesOf(db: DatabaseSync, project: string): InferredEdgeRow[] {
  return db.prepare('SELECT ticket, waits_on, reason FROM inferred_edges WHERE project = ? ORDER BY ticket, waits_on').all(project)
    .map((row) => ({ ticket: String(row['ticket']), waitsOn: String(row['waits_on']), reason: String(row['reason']) }));
}

/** The tickets `ticket` waits on only because Bullpen inferred an ordering (upper-case ids). */
export function inferredWaitsOf(db: DatabaseSync, ticket: string): Set<string> {
  const rows = db.prepare('SELECT waits_on FROM inferred_edges WHERE ticket = ?').all(ticket.toUpperCase());
  return new Set(rows.map((row) => String(row['waits_on'])));
}

export function recordInferredEdge(db: DatabaseSync, project: string, edge: InferredEdgeRow, now: Date): void {
  db.prepare(`INSERT INTO inferred_edges (ticket, waits_on, project, reason, created_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(ticket, waits_on) DO UPDATE SET reason = excluded.reason, created_at = excluded.created_at`)
    .run(edge.ticket, edge.waitsOn, project, edge.reason, now.toISOString());
}

export function forgetInferredEdge(db: DatabaseSync, ticket: string, waitsOn: string): void {
  db.prepare('DELETE FROM inferred_edges WHERE ticket = ? AND waits_on = ?').run(ticket, waitsOn);
}
