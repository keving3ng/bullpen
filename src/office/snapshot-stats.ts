import type { DatabaseSync } from 'node:sqlite';
import { MAX_READY, MAX_TOTAL } from './snapshot-schema.js';
import type { SnapshotTotals } from './snapshot-schema.js';
import { isRecord } from '../errors.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HEARTBEAT_STATE_ID = 1;
const SHIPPED_OUTCOME = 'done';
const TRIAGE_OFF_COMMAND = 'triage_off';

function countOf(db: DatabaseSync, sql: string, ...params: string[]): number {
  const row = db.prepare(sql).get(...params);
  return Math.min(Number(row?.['n'] ?? 0), MAX_TOTAL);
}

function cutoffIso(now: Date): string {
  return new Date(now.getTime() - DAY_MS).toISOString();
}

export function totalsSince(db: DatabaseSync, now: Date): SnapshotTotals {
  const since = cutoffIso(now);
  return {
    shipped_24h: countOf(db, 'SELECT COUNT(*) AS n FROM runs WHERE outcome = ? AND ended_at >= ?', SHIPPED_OUTCOME, since),
    runs_24h: countOf(db, 'SELECT COUNT(*) AS n FROM runs WHERE started_at >= ?', since),
    triaged_24h: countOf(db, "SELECT COUNT(*) AS n FROM events WHERE kind = 'triage' AND ts >= ?", since),
  };
}

export function lastShippedAt(db: DatabaseSync, project: string): string | undefined {
  const row = db.prepare('SELECT MAX(ended_at) AS at FROM runs WHERE project = ? AND outcome = ?').get(project, SHIPPED_OUTCOME);
  const at = row?.['at'];
  return typeof at === 'string' ? at : undefined;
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
