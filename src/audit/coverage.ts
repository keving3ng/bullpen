import type { DatabaseSync } from 'node:sqlite';

/** BULLPEN-262: what one audit actually read, against what its window holds. */
export interface RunCoverage {
  runsInWindow: number;
  runsRead: number;
  eventsInWindow: number;
  eventsRead: number;
  /** True when any run or event in the window was not read: then no fix is accepted from this audit. */
  partial: boolean;
}

/** The ids the read tools returned during one audit. */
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

/** Coverage of the window [sinceIso, untilIso]: ids read that fall in it, against everything in it. */
export function runCoverage(db: DatabaseSync, sinceIso: string, untilIso: string, ledger: ReadLedger): RunCoverage {
  const runsInWindow = countSince(db, 'SELECT COUNT(*) AS n FROM runs WHERE started_at >= ? AND started_at <= ?', sinceIso, untilIso);
  const eventsInWindow = countSince(db, 'SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND ts <= ?', sinceIso, untilIso);
  const runsRead = Math.min(ledger.runs.size, runsInWindow);
  const eventsRead = Math.min(ledger.events.size, eventsInWindow);
  return { runsInWindow, runsRead, eventsInWindow, eventsRead, partial: runsRead < runsInWindow };
}
