import type { DatabaseSync } from 'node:sqlite';
import { readLiveOverride } from '../store/live-overrides.js';
import type { RunLimits } from './pacer.js';
import { isSprint } from './weekly-pace.js';

export function isSprintNow(db: DatabaseSync, now: Date): boolean {
  const override = readLiveOverride(db, 'sprint');
  return override === undefined ? isSprint(now) : override.value === 1;
}

export function liveRunLimits(db: DatabaseSync, configured: RunLimits): RunLimits {
  const override = readLiveOverride(db, 'run_limit');
  return override === undefined ? configured : { daytime: override.value, sprint: override.value };
}

export function areStartsPaused(db: DatabaseSync): boolean {
  return readLiveOverride(db, 'starts_paused') !== undefined;
}
