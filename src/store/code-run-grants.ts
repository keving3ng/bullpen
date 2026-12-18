import type { DatabaseSync } from 'node:sqlite';

/**
 * BULLPEN-175: Kevin's one-off code run for one ticket of a protected docs project (kegclaude). Only his tap (or his
 * typed choice) of the code-written "Allow one code run" option creates a grant (src/leon/ticket-decisions.ts). It
 * covers the ticket's text as it read then (its fingerprint) and the paths the ticket named then, and the next run of
 * that ticket uses it up: that run alone may change code under those paths (src/coordinator/docs-guard.ts).
 */
export interface CodeRunGrant {
  ticket: string;
  project: string;
  fingerprint: string;
  paths: string[];
}

/** Records a grant; a new one replaces the ticket's earlier grant, used or not. */
export function recordCodeRunGrant(db: DatabaseSync, grant: CodeRunGrant, askEventId: number, now: Date): void {
  db.prepare(`INSERT INTO code_run_grants (ticket, project, fingerprint, paths, ask_event_id, granted_at, used_by_run, used_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)
    ON CONFLICT(ticket) DO UPDATE SET project = excluded.project, fingerprint = excluded.fingerprint, paths = excluded.paths,
      ask_event_id = excluded.ask_event_id, granted_at = excluded.granted_at, used_by_run = NULL, used_at = NULL`)
    .run(grant.ticket.toUpperCase(), grant.project, grant.fingerprint, JSON.stringify(grant.paths), askEventId, now.toISOString());
}

/** True while the ticket has an unused grant for its text as it reads now (`fingerprint`). */
export function hasOpenCodeRunGrant(db: DatabaseSync, ticket: string, fingerprint: string): boolean {
  return db.prepare('SELECT 1 AS hit FROM code_run_grants WHERE ticket = ? AND fingerprint = ? AND used_at IS NULL').get(ticket.toUpperCase(), fingerprint) !== undefined;
}

/**
 * Uses up the ticket's grant for run `runId` and returns its paths, or undefined when there is none for this text.
 * One statement, so two runs can never both use it.
 */
export function useCodeRunGrant(db: DatabaseSync, ticket: string, fingerprint: string, runId: string, now: Date): string[] | undefined {
  const row = db.prepare('UPDATE code_run_grants SET used_by_run = ?, used_at = ? WHERE ticket = ? AND fingerprint = ? AND used_at IS NULL RETURNING paths')
    .get(runId, now.toISOString(), ticket.toUpperCase(), fingerprint);
  if (row === undefined) return undefined;
  const parsed: unknown = JSON.parse(String(row['paths']));
  return Array.isArray(parsed) ? parsed.filter((path): path is string => typeof path === 'string') : [];
}
