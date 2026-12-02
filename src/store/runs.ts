import type { DatabaseSync } from 'node:sqlite';

/** An ended coordinator run as Leon sees it. */
export interface RecentRun {
  runId: string;
  project: string;
  ticket: string;
  directive: number;
  status: string;
  outcome: string | null;
  startedAt: string;
  endedAt: string;
  /** From the run's latest blocked/error/usage_pause event, when there is one. */
  reason?: string;
}

export interface RecentRunsQuery {
  project?: string;
  limit: number;
}

const REASON_EVENT_KINDS = "'blocked', 'error', 'usage_pause'";
const MS_PER_SECOND = 1_000;

function stringOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function toRecentRun(row: Record<string, unknown>): RecentRun {
  return {
    runId: String(row['id']),
    project: String(row['project']),
    ticket: String(row['ticket']),
    directive: Number(row['directive']),
    status: String(row['status']),
    outcome: stringOrNull(row['outcome']),
    startedAt: String(row['started_at']),
    endedAt: String(row['ended_at']),
  };
}

function usagePauseReason(resetsAt: unknown): string {
  if (typeof resetsAt !== 'number') return 'usage limit reached';
  return `usage limit reached; resets at ${new Date(resetsAt * MS_PER_SECOND).toISOString()}`;
}

function reasonFromEvent(kind: string, payload: Record<string, unknown>): string | undefined {
  if (kind === 'usage_pause') return usagePauseReason(payload['resetsAt']);
  const text = kind === 'blocked' ? payload['reason'] : payload['message'];
  return typeof text === 'string' ? text : undefined;
}

function latestReason(db: DatabaseSync, runId: string): string | undefined {
  const row = db
    .prepare(
      `SELECT kind, payload FROM events WHERE kind IN (${REASON_EVENT_KINDS}) AND json_extract(payload, '$.runId') = ? `
        + 'ORDER BY id DESC LIMIT 1',
    )
    .get(runId);
  if (row === undefined) return undefined;
  const payload: unknown = JSON.parse(String(row['payload']));
  if (typeof payload !== 'object' || payload === null) return undefined;
  return reasonFromEvent(String(row['kind']), payload as Record<string, unknown>);
}

function endedRunRows(db: DatabaseSync, query: RecentRunsQuery): Record<string, unknown>[] {
  const order = 'ORDER BY ended_at DESC, rowid DESC LIMIT ?';
  if (query.project === undefined) {
    return db.prepare(`SELECT * FROM runs WHERE ended_at IS NOT NULL ${order}`).all(query.limit);
  }
  return db.prepare(`SELECT * FROM runs WHERE ended_at IS NOT NULL AND project = ? ${order}`).all(query.project, query.limit);
}

/** Ended runs (never running ones), newest first, each with its blocked/error reason when one was logged. */
export function listRecentRuns(db: DatabaseSync, query: RecentRunsQuery): RecentRun[] {
  return endedRunRows(db, query).map((row) => {
    const run = toRecentRun(row);
    const reason = latestReason(db, run.runId);
    return reason === undefined ? run : { ...run, reason };
  });
}
