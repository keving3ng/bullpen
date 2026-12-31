import type { DatabaseSync } from 'node:sqlite';
import type { HistoryFeed } from '../history/feed.js';
import type { ShippedChange } from '../history/shipped.js';
import { MAX_READY, MAX_TOTAL } from './snapshot-schema.js';
import type { SnapshotTotals } from './snapshot-schema.js';
import { isRecord } from '../errors.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HEARTBEAT_STATE_ID = 1;
const TRIAGE_OFF_COMMAND = 'triage_off';

function countOf(db: DatabaseSync, sql: string, ...params: string[]): number {
  const row = db.prepare(sql).get(...params);
  return Math.min(Number(row?.['n'] ?? 0), MAX_TOTAL);
}

function cutoffIso(now: Date): string {
  return new Date(now.getTime() - DAY_MS).toISOString();
}

export function totalsSince(db: DatabaseSync, now: Date, history: HistoryFeed): SnapshotTotals {
  const since = cutoffIso(now);
  const shippedSince = cutoffIso(new Date(history.generated_at));
  return {
    shipped_24h: Math.min(changesOf(history).filter((change) => change.shipped_at >= shippedSince).length, MAX_TOTAL),
    runs_24h: countOf(db, 'SELECT COUNT(*) AS n FROM runs WHERE started_at >= ?', since),
    triaged_24h: countOf(db, "SELECT COUNT(*) AS n FROM events WHERE kind = 'triage' AND ts >= ?", since),
  };
}

function changesOf(history: HistoryFeed): ShippedChange[] {
  return history.days.flatMap((day) => day.changes);
}

export function lastShippedAt(history: HistoryFeed, workbenchProject: string): string | undefined {
  return changesOf(history)
    .filter((change) => change.project === workbenchProject)
    .map((change) => change.shipped_at)
    .sort()
    .at(-1);
}

function readyProjectsOf(snapshot: unknown): string[] {
  if (!isRecord(snapshot) || !Array.isArray(snapshot['ready'])) return [];
  return snapshot['ready'].flatMap((candidate: unknown) => (isRecord(candidate) && candidate['held'] !== true && typeof candidate['project'] === 'string' ? [candidate['project']] : []));
}

export function readyCountsByProject(db: DatabaseSync): Map<string, number> {
  const counts = new Map<string, number>();
  const row = db.prepare('SELECT snapshot FROM heartbeat_state WHERE id = ?').get(HEARTBEAT_STATE_ID);
  if (row === undefined) return counts;
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(row['snapshot']));
  } catch {
    return counts;
  }
  const snapshot = isRecord(parsed) ? parsed['snapshot'] : undefined;
  for (const project of readyProjectsOf(snapshot)) counts.set(project, Math.min((counts.get(project) ?? 0) + 1, MAX_READY));
  return counts;
}

function latestTs(db: DatabaseSync, sql: string): string | undefined {
  const row = db.prepare(sql).get();
  const ts = row?.['ts'];
  return typeof ts === 'string' ? ts : undefined;
}

export function triagePausedAt(db: DatabaseSync): string | undefined {
  return latestTs(
    db,
    `SELECT MAX(ts) AS ts FROM events WHERE kind = 'triage_paused'
       OR (kind = 'answer' AND json_extract(payload, '$.command') = '${TRIAGE_OFF_COMMAND}')`,
  );
}

export function triageLastRunAt(db: DatabaseSync): string | undefined {
  return latestTs(db, "SELECT MAX(ts) AS ts FROM events WHERE kind = 'triage_run'");
}
