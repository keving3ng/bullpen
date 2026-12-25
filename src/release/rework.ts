import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

export const MAX_REWORK_RUNS = 3;
export const REWORK_STAGE = 'release_rework';
const ACTOR = 'release';

export interface Rework {
  ticket: string;
  release: string;
  project: string;
  rerun: boolean;
  findings: string;
}

export function reworkRuns(db: DatabaseSync, ticket: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'deploy' AND ticket = ? AND json_extract(payload, '$.stage') = ? AND json_extract(payload, '$.rerun') = 1")
    .get(ticket, REWORK_STAGE);
  return Number(row?.['n'] ?? 0);
}

export function recordRework(db: DatabaseSync, redactor: Redactor, rework: Rework): void {
  const { ticket, release, project, rerun, findings } = rework;
  appendEvent(db, redactor, { actor: ACTOR, kind: 'deploy', project, ticket, payload: { stage: REWORK_STAGE, release, rerun, findings } });
}

export function latestReworkFindings(db: DatabaseSync, ticket: string): string | undefined {
  const row = db
    .prepare("SELECT json_extract(payload, '$.findings') AS findings, json_extract(payload, '$.rerun') AS rerun FROM events WHERE kind = 'deploy' AND ticket = ? AND json_extract(payload, '$.stage') = ? ORDER BY id DESC LIMIT 1")
    .get(ticket, REWORK_STAGE);
  return row?.['rerun'] === 1 ? String(row['findings']) : undefined;
}
