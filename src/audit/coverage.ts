import type { DatabaseSync } from 'node:sqlite';
import { TOOL_END_KIND } from '../store/tool-end.js';

export interface RunCoverage {
  runsInWindow: number;
  runsRead: number;
  eventsInWindow: number;
  eventsRead: number;
  partial: boolean;
}

export interface ReadLedger {
  runs: Set<string>;
  events: Set<number>;
}

export function emptyLedger(): ReadLedger {
  return { runs: new Set(), events: new Set() };
}

function countSince(db: DatabaseSync, sql: string, sinceIso: string, untilIso: string): number {
  const row = db.prepare(sql).get(sinceIso, untilIso);
  return row === undefined ? 0 : Number(row['n']);
}

export function runCoverage(db: DatabaseSync, sinceIso: string, untilIso: string, ledger: ReadLedger): RunCoverage {
  const runsInWindow = countSince(db, 'SELECT COUNT(*) AS n FROM runs WHERE started_at >= ? AND started_at <= ?', sinceIso, untilIso);
  const eventsInWindow = countSince(db, `SELECT COUNT(*) AS n FROM events WHERE kind <> '${TOOL_END_KIND}' AND ts >= ? AND ts <= ?`, sinceIso, untilIso);
  const runsRead = Math.min(ledger.runs.size, runsInWindow);
  const eventsRead = Math.min(ledger.events.size, eventsInWindow);
  return { runsInWindow, runsRead, eventsInWindow, eventsRead, partial: runsRead < runsInWindow };
}
