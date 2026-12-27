import type { DatabaseSync } from 'node:sqlite';
import { WEEK_PER_FIVE_HOUR } from './weekly-pace.js';

export const FIVE_HOUR_MODES = ['auto', 'on', 'off'] as const;
export type FiveHourMode = (typeof FIVE_HOUR_MODES)[number];

export interface PlanSettings {
  fiveHour: FiveHourMode;
  weekShare: number;
}

export function readPlanSettings(db: DatabaseSync): PlanSettings {
  const row = db.prepare('SELECT five_hour_mode, week_share FROM pacer_state WHERE id = 1').get();
  const share = row?.['week_share'];
  return {
    fiveHour: FIVE_HOUR_MODES.find((mode) => mode === row?.['five_hour_mode']) ?? 'auto',
    weekShare: typeof share === 'number' ? share : WEEK_PER_FIVE_HOUR,
  };
}

export function writeFiveHourMode(db: DatabaseSync, mode: FiveHourMode): void {
  db.prepare('INSERT INTO pacer_state (id, five_hour_mode) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET five_hour_mode = excluded.five_hour_mode').run(mode);
}

export function writeWeekShare(db: DatabaseSync, share: number | undefined): void {
  db.prepare('INSERT INTO pacer_state (id, week_share) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET week_share = excluded.week_share').run(share ?? null);
}
