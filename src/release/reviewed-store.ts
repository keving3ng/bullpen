import type { DatabaseSync } from 'node:sqlite';

export const REVIEWED_STAGE = 'reviewed_release';
const OF_PROJECT = "FROM events WHERE project = ? AND kind IN ('deploy', 'error') AND json_extract(payload, '$.stage') = ?";

export interface Passed {
  head: string;
  base: string;
  covers: string[];
  tickets: string[];
}

export interface Entry extends Passed {
  state: 'passed' | 'objected' | 'recorded';
  findings?: string;
  blamed?: string[];
  reviewed?: string[];
  decisions?: string;
}

export interface Retry {
  retryAt: number;
  head: string | undefined;
  failures: number;
}

function newest(db: DatabaseSync, project: string, condition: string): Record<string, unknown> | undefined {
  const row = db.prepare(`SELECT payload ${OF_PROJECT} AND ${condition} ORDER BY id DESC LIMIT 1`).get(project, REVIEWED_STAGE);
  return row === undefined ? undefined : (JSON.parse(String(row['payload'])) as Record<string, unknown>);
}

export function isProven(db: DatabaseSync, project: string): boolean {
  return newest(db, project, "json_extract(payload, '$.proven') = 1") !== undefined;
}

export function lastEntry(db: DatabaseSync, project: string): Entry | undefined {
  return newest(db, project, "json_extract(payload, '$.state') IS NOT NULL") as Entry | undefined;
}

export function settledHead(db: DatabaseSync, project: string): string | undefined {
  const row = newest(db, project, "(json_extract(payload, '$.proven') = 1 OR json_extract(payload, '$.state') = 'recorded')");
  const commit = row?.['settled'] ?? row?.['head'];
  return typeof commit === 'string' ? commit : undefined;
}

export function storedRetry(db: DatabaseSync, project: string): Retry | undefined {
  const row = newest(db, project, `(${['retryAt', 'state', 'proven', 'released'].map((field) => `json_extract(payload, '$.${field}') IS NOT NULL`).join(' OR ')})`);
  return row?.['retryAt'] === undefined ? undefined : (row as unknown as Retry);
}

export function wasRecordedLive(db: DatabaseSync, project: string, commit: string): boolean {
  const row = db
    .prepare(`SELECT 1 ${OF_PROJECT} AND json_extract(payload, '$.state') = 'recorded' AND EXISTS (SELECT 1 FROM json_each(payload, '$.covers') WHERE value = ?) LIMIT 1`)
    .get(project, REVIEWED_STAGE, commit);
  return row !== undefined;
}

export function objectionsTo(db: DatabaseSync, project: string, head: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n ${OF_PROJECT} AND json_extract(payload, '$.state') = 'objected' AND json_extract(payload, '$.head') = ?`).get(project, REVIEWED_STAGE, head);
  return Number(row?.['n'] ?? 0);
}
