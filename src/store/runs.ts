import type { DatabaseSync } from 'node:sqlite';

export interface RecentRun {
  runId: string;
  project: string;
  ticket: string;
  directive: number;
  status: string;
  outcome: string | null;
  server: string;
  startedAt: string;
  endedAt: string;
  reason?: string;
}

export interface RecentRunsQuery {
  project?: string;
  endedSince?: string;
  limit: number;
}

export const AWAITING_DEPLOY_STATUS = 'awaiting_deploy';
const REASON_EVENT_KINDS = "'blocked', 'error', 'usage_pause', 'done'";
const DONE_KIND = 'done';
const DONE_OUTCOME = 'done';
const UNKNOWN_SERVER = 'unknown';
const MS_PER_SECOND = 1_000;

function stringOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

export function serverOf(row: Record<string, unknown>): string {
  return stringOrNull(row['server']) ?? UNKNOWN_SERVER;
}

function toRecentRun(row: Record<string, unknown>): RecentRun {
  return {
    runId: String(row['id']),
    project: String(row['project']),
    ticket: String(row['ticket']),
    directive: Number(row['directive']),
    status: String(row['status']),
    outcome: stringOrNull(row['outcome']),
    server: serverOf(row),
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

function reasonFromRow(row: Record<string, unknown>): string | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(String(row['payload']));
  } catch {
    return undefined;
  }
  if (typeof payload !== 'object' || payload === null) return undefined;
  return reasonFromEvent(String(row['kind']), payload as Record<string, unknown>);
}

function latestReasons(db: DatabaseSync, runIds: string[]): Map<string, string> {
  const reasons = new Map<string, string>();
  if (runIds.length === 0) return reasons;
  const placeholders = runIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT run_id, kind, payload FROM (SELECT id, kind, payload, json_extract(payload, '$.runId') AS run_id FROM events `
        + `WHERE kind IN (${REASON_EVENT_KINDS})) WHERE run_id IN (${placeholders}) ORDER BY id DESC`,
    )
    .all(...runIds);
  const seen = new Set<string>();
  for (const row of rows) {
    const runId = String(row['run_id']);
    if (seen.has(runId)) continue;
    seen.add(runId);
    if (String(row['kind']) === DONE_KIND) continue;
    const reason = reasonFromRow(row);
    if (reason !== undefined) reasons.set(runId, reason);
  }
  return reasons;
}

function endedRunRows(db: DatabaseSync, query: RecentRunsQuery): Record<string, unknown>[] {
  const order = 'ORDER BY ended_at DESC, rowid DESC LIMIT ?';
  const since = query.endedSince ?? '';
  if (query.project === undefined) {
    return db.prepare(`SELECT * FROM runs WHERE ended_at >= ? ${order}`).all(since, query.limit);
  }
  return db.prepare(`SELECT * FROM runs WHERE ended_at >= ? AND project = ? ${order}`).all(since, query.project, query.limit);
}

function withReasons(db: DatabaseSync, rows: Record<string, unknown>[]): RecentRun[] {
  const runs = rows.map(toRecentRun);
  const recordedReasons = new Map<string, string>();
  for (const row of rows) {
    const recorded = stringOrNull(row['reason']);
    if (recorded !== null) recordedReasons.set(String(row['id']), recorded);
  }
  const reasons = latestReasons(db, runs.map((run) => run.runId));
  return runs.map((run) => {
    const recorded = recordedReasons.get(run.runId);
    const reason = recorded ?? (run.outcome === DONE_OUTCOME ? undefined : reasons.get(run.runId));
    return reason === undefined ? run : { ...run, reason };
  });
}

export function listRecentRuns(db: DatabaseSync, query: RecentRunsQuery): RecentRun[] {
  return withReasons(db, endedRunRows(db, query));
}

export function listLatestRunPerTicket(db: DatabaseSync, keep: (run: RecentRun, position: number) => boolean): RecentRun[] {
  const rows = db
    .prepare(
      'SELECT * FROM (SELECT *, rowid AS run_order, ROW_NUMBER() OVER (PARTITION BY ticket ORDER BY ended_at DESC, rowid DESC) AS ticket_rank FROM runs WHERE ended_at IS NOT NULL) '
        + 'WHERE ticket_rank = 1 ORDER BY ended_at DESC, run_order DESC',
    )
    .all();
  return withReasons(db, rows.filter((row, position) => keep(toRecentRun(row), position)));
}
