import type { DatabaseSync } from 'node:sqlite';

/**
 * BULLPEN-123: which projects have their "someone outside Bullpen pushed" alert muted. A muted project's pushes are
 * still recorded as events and counted in the weekly digest; only the Telegram alert (the heartbeat's docs gap) is
 * left out, and never for a push that touches an instruction file agents load (instruction-paths.ts).
 */

/** The event stage a muted push is recorded under. */
export const MUTED_PUSH_STAGE = 'docs_gap_muted';

export function mutePushes(db: DatabaseSync, project: string, actor: string, now: Date): boolean {
  const result = db.prepare('INSERT OR IGNORE INTO push_mutes (project, set_by, set_at) VALUES (?, ?, ?)').run(project, actor, now.toISOString());
  return Number(result.changes) > 0;
}

export function unmutePushes(db: DatabaseSync, project: string): boolean {
  return Number(db.prepare('DELETE FROM push_mutes WHERE project = ?').run(project).changes) > 0;
}

export function isPushMuted(db: DatabaseSync, project: string): boolean {
  return db.prepare('SELECT 1 AS hit FROM push_mutes WHERE project = ?').get(project) !== undefined;
}

export function listPushMutes(db: DatabaseSync): string[] {
  return db.prepare('SELECT project FROM push_mutes ORDER BY project').all().map((row) => String(row['project']));
}

/** Muted pushes recorded in the window, per project: the digest's "N outside pushes to X, muted" lines. */
export function mutedPushCounts(db: DatabaseSync, since: Date, until: Date): Map<string, number> {
  const rows = db.prepare(
    "SELECT project, COUNT(*) AS n FROM events WHERE kind = 'warn' AND ts > ? AND ts <= ? AND json_extract(payload, '$.stage') = ? GROUP BY project ORDER BY project",
  ).all(since.toISOString(), until.toISOString(), MUTED_PUSH_STAGE);
  return new Map(rows.map((row) => [String(row['project']), Number(row['n'])]));
}
