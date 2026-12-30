import type { DatabaseSync } from 'node:sqlite';
import { readLiveOverride } from '../store/live-overrides.js';
import type { RunLimits } from './pacer.js';
import { isSprint } from './weekly-pace.js';

export const BECKWITH_MAX_RUNS = 4;

export function isSprintNow(db: DatabaseSync, now: Date): boolean {
  const override = readLiveOverride(db, 'sprint');
  return override === undefined ? isSprint(now) : override.value === 1;
}

export function liveRunLimits(db: DatabaseSync, configured: RunLimits): RunLimits {
  const override = readLiveOverride(db, 'run_limit');
  return override === undefined ? configured : { daytime: override.value, sprint: override.value };
}

export function liveBeckwithRunLimit(db: DatabaseSync): number {
  return readLiveOverride(db, 'beckwith_run_limit')?.value ?? BECKWITH_MAX_RUNS;
}

export function isBeckwithAlways(db: DatabaseSync): boolean {
  return readLiveOverride(db, 'beckwith_always') !== undefined;
}

export function doesBeckwithTakeRuns(db: DatabaseSync, now: Date): boolean {
  return isBeckwithAlways(db) || isSprintNow(db, now);
}

export function areStartsPaused(db: DatabaseSync): boolean {
  return readLiveOverride(db, 'starts_paused') !== undefined;
}
