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
  /**
   * From the run's latest blocked/error/usage_pause event, when there is one and no later `done` event
   * superseded it. Never set on a run whose outcome is done: a self-deploy park's "waiting for approval"
   * text must not outlive the deploy that then succeeded.
   */
  reason?: string;
}

export interface RecentRunsQuery {
  project?: string;
  limit: number;
}

/** `done` is read too, only so that a later done event clears an earlier reason. */
const REASON_EVENT_KINDS = "'blocked', 'error', 'usage_pause', 'done'";
const DONE_KIND = 'done';
const DONE_OUTCOME = 'done';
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

/** A corrupt payload gives no reason rather than failing the whole list. */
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

/**
 * The reason of each listed run from its latest blocked/error/usage_pause/done event, in one query (the
 * events_kind_id index narrows it to those kinds) instead of one scan per run. When that latest event is
 * done, the run has no reason.
 */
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
  if (query.project === undefined) {
    return db.prepare(`SELECT * FROM runs WHERE ended_at IS NOT NULL ${order}`).all(query.limit);
  }
  return db.prepare(`SELECT * FROM runs WHERE ended_at IS NOT NULL AND project = ? ${order}`).all(query.project, query.limit);
}

/**
 * Ended runs (never running ones), newest first, each with its blocked/error reason when one was logged
 * and not superseded. A run whose outcome is done never carries a reason.
 */
export function listRecentRuns(db: DatabaseSync, query: RecentRunsQuery): RecentRun[] {
  const rows = endedRunRows(db, query);
  const runs = rows.map(toRecentRun);
  const recordedReasons = new Map<string, string>();
  for (const row of rows) {
    const recorded = stringOrNull(row['reason']);
    if (recorded !== null) recordedReasons.set(String(row['id']), recorded);
  }
  const reasons = latestReasons(db, runs.map((run) => run.runId));
  return runs.map((run) => {
    // BULLPEN-152: a reason stored on the run's own row (a requeue's) beats one found in its events.
    const recorded = recordedReasons.get(run.runId);
    const reason = recorded ?? (run.outcome === DONE_OUTCOME ? undefined : reasons.get(run.runId));
    return reason === undefined ? run : { ...run, reason };
  });
}
