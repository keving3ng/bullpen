import type { DatabaseSync } from 'node:sqlite';
import type { TicketInformation, WorkbenchClient } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import { REWORK_STAGE } from '../release/rework.js';
import { RELEASE_STOP_OUTCOME, START_TEXT_CHANGED_OUTCOME } from '../run-outcomes.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

const RECENT_UNDONE_MS = 24 * 60 * 60_000;
const RETRY_OUTCOMES = ['limit_hit', 'requeued', RELEASE_STOP_OUTCOME] as const;
const RETRY_AT_ONCE_OUTCOMES = ['done', START_TEXT_CHANGED_OUTCOME, 'interrupted'] as const;
const RETRY_COOLDOWN_MS = 10 * 60_000;
const MS_PER_SECOND = 1000;

export interface RetryWaitDeps {
  db: DatabaseSync;
  redactor: Redactor;
  workbench: Pick<WorkbenchClient, 'listInformation'>;
  informingWriteRule: () => Promise<(entry: TicketInformation) => boolean>;
  now: () => Date;
}

export function endedUndoneRecently(db: DatabaseSync, ticket: string, now: Date): boolean {
  const since = new Date(now.getTime() - RECENT_UNDONE_MS).toISOString();
  const retrySince = new Date(now.getTime() - RETRY_COOLDOWN_MS).toISOString();
  const row = db
    .prepare(`SELECT 1 AS hit FROM runs WHERE ticket = ? AND ended_at IS NOT NULL AND ended_at >= ? AND COALESCE(outcome, status) NOT IN (${RETRY_AT_ONCE_OUTCOMES.map(() => '?').join(', ')})
      AND (COALESCE(outcome, status) NOT IN (${RETRY_OUTCOMES.map(() => '?').join(', ')}) OR ended_at >= ?)
      AND ended_at > COALESCE((SELECT MAX(ts) FROM events WHERE kind = 'deploy' AND ticket = runs.ticket AND json_extract(payload, '$.stage') = ? AND json_extract(payload, '$.rerun') = 1), '') LIMIT 1`)
    .get(ticket, since, ...RETRY_AT_ONCE_OUTCOMES, ...RETRY_OUTCOMES, retrySince, REWORK_STAGE);
  return row !== undefined;
}

function lastRunEndedAt(db: DatabaseSync, ticket: string): string {
  const row = db.prepare('SELECT MAX(ended_at) AS ended FROM runs WHERE ticket = ?').get(ticket);
  return String(row?.['ended']);
}

function toldToGoAheadSince(db: DatabaseSync, ticket: string, since: string): boolean {
  const row = db
    .prepare(`SELECT 1 AS hit FROM events AS e WHERE e.ticket = ? AND e.ts > ? AND e.kind = 'ticket_decision' AND (
        (e.actor = 'kevin' AND json_extract(e.payload, '$.source') = 'boardroom_answer' AND json_extract(e.payload, '$.result') = 'go_ahead')
        OR (json_extract(e.payload, '$.source') IN ('dependency', 'config_change') AND json_extract(e.payload, '$.result') = 'ready'
          AND NOT EXISTS (SELECT 1 FROM events AS earlier WHERE earlier.kind = 'ticket_decision' AND earlier.ticket = e.ticket AND earlier.id < e.id
            AND json_extract(earlier.payload, '$.dependency') = json_extract(e.payload, '$.dependency')))
      ) LIMIT 1`)
    .get(ticket, since);
  return row !== undefined;
}

async function writtenByOthersSince(deps: RetryWaitDeps, ticket: string, since: string): Promise<boolean> {
  const sinceSeconds = Date.parse(since) / MS_PER_SECOND;
  try {
    const written = (await deps.workbench.listInformation?.(ticket)) ?? [];
    const informing = await deps.informingWriteRule();
    return written.some((entry) => entry.createdAt > sinceSeconds && informing(entry));
  } catch (error) {
    appendEvent(deps.db, deps.redactor, { actor: 'heartbeat', kind: 'error', ticket, payload: { stage: 'retry_change_check', message: errorMessage(error) } });
    return false;
  }
}

export async function changedSinceUndoneRun(deps: RetryWaitDeps, ticket: string): Promise<boolean> {
  if (!endedUndoneRecently(deps.db, ticket, deps.now())) return false;
  const since = lastRunEndedAt(deps.db, ticket);
  return toldToGoAheadSince(deps.db, ticket, since) || writtenByOthersSince(deps, ticket, since);
}
