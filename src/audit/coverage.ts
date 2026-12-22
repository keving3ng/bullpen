import type { DatabaseSync } from 'node:sqlite';

/** BULLPEN-262: the most runs one run read returns. A window with more runs than this is only partly reviewed. */
export const RUN_READ_CAP = 100;

export interface RunCoverage {
  runsInWindow: number;
  runsAvailable: number;
  partial: boolean;
}

/** How many runs in the audit window the audit's run read could reach, and whether the read cap cut any off. */
export function runCoverage(db: DatabaseSync, sinceIso: string): RunCoverage {
  const row = db.prepare('SELECT COUNT(*) AS n FROM runs WHERE started_at >= ?').get(sinceIso);
  const runsInWindow = row === undefined ? 0 : Number(row['n']);
  return {
    runsInWindow,
    runsAvailable: Math.min(runsInWindow, RUN_READ_CAP),
    partial: runsInWindow > RUN_READ_CAP,
  };
}
