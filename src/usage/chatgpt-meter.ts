import type { DatabaseSync } from 'node:sqlite';
import { PERCENT, RESET_JITTER_SECONDS, WEEK_HELD_BACK, type Reading } from '../leftover/rule.js';
import { inTransaction } from '../store/transaction.js';

const MS_PER_SECOND = 1000;
const STALE_AFTER_SECONDS = 2 * 3600;
const WEEKS_SHOWN = 8;

export interface LimitsSeen {
  fiveHour: { usedPercent: number; resetsAt: string };
  week: { usedPercent: number; resetsAt: string };
  readAt: string;
}

export interface ChatgptWeek {
  resetAt: string;
  readAt: string;
  lastUsedPercent: number;
  usedPercent: number | null;
  unusedPoints: number | null;
  heldBackPoints: number;
}

export interface ChatgptMeter {
  limits: (LimitsSeen & { stale: boolean; fiveHourReset: boolean; weekReset: boolean }) | null;
  weeks: ChatgptWeek[];
}

const toSeconds = (at: Date): number => Math.floor(at.getTime() / MS_PER_SECOND);
const toIso = (seconds: number): string => new Date(seconds * MS_PER_SECOND).toISOString();

function saveWeek(db: DatabaseSync, reading: Reading, now: number): void {
  if (reading.weekResetsAt <= now) return;
  const insert = (): void => {
    db.prepare('INSERT INTO chatgpt_weeks (resets_at, week_used, read_at) VALUES (?, ?, ?)').run(reading.weekResetsAt, reading.weekUsed, now);
  };
  const latest = db.prepare('SELECT id, resets_at, week_used FROM chatgpt_weeks ORDER BY id DESC LIMIT 1').get();
  if (latest === undefined) {
    insert();
    return;
  }
  const id = Number(latest['id']);
  const resetsAt = Number(latest['resets_at']);
  const movedBy = reading.weekResetsAt - resetsAt;
  if (now >= resetsAt) {
    if (movedBy > RESET_JITTER_SECONDS) insert();
    return;
  }
  if (movedBy > RESET_JITTER_SECONDS && reading.weekUsed < Number(latest['week_used'])) {
    db.prepare('UPDATE chatgpt_weeks SET resets_at = ? WHERE id = ?').run(now, id);
    insert();
    return;
  }
  db.prepare('UPDATE chatgpt_weeks SET resets_at = ?, week_used = ?, read_at = ? WHERE id = ?').run(reading.weekResetsAt, reading.weekUsed, now, id);
}

export function saveReading(db: DatabaseSync, reading: Reading, now: Date): void {
  inTransaction(db, () => {
    db.prepare('INSERT OR REPLACE INTO chatgpt_reading (id, week_used, week_resets_at, window_used, window_resets_at, read_at) VALUES (1, ?, ?, ?, ?, ?)')
      .run(reading.weekUsed, reading.weekResetsAt, reading.windowUsed, reading.windowResetsAt, now.toISOString());
    saveWeek(db, reading, toSeconds(now));
  });
}

export function lastReading(db: DatabaseSync): LimitsSeen | undefined {
  const row = db.prepare('SELECT * FROM chatgpt_reading').get();
  if (row === undefined) return undefined;
  const limit = (used: string, resetsAt: string): LimitsSeen['week'] => ({ usedPercent: Number(row[used]), resetsAt: toIso(Number(row[resetsAt])) });
  return { fiveHour: limit('window_used', 'window_resets_at'), week: limit('week_used', 'week_resets_at'), readAt: String(row['read_at']) };
}

export function endedWeeks(db: DatabaseSync, now: Date): ChatgptWeek[] {
  return db.prepare('SELECT resets_at, week_used, read_at FROM chatgpt_weeks WHERE resets_at <= ? ORDER BY id DESC LIMIT ?').all(toSeconds(now), WEEKS_SHOWN)
    .map((row) => {
      const [resetAt, used, readAt] = [Number(row['resets_at']), Number(row['week_used']), Number(row['read_at'])];
      const measured = resetAt - readAt <= STALE_AFTER_SECONDS;
      return {
        resetAt: toIso(resetAt),
        readAt: toIso(readAt),
        lastUsedPercent: used,
        usedPercent: measured ? used : null,
        unusedPoints: measured ? Math.max(0, PERCENT - used) : null,
        heldBackPoints: WEEK_HELD_BACK,
      };
    });
}

export function chatgptMeter(db: DatabaseSync, now: Date): ChatgptMeter {
  const seen = lastReading(db);
  const hasPassed = (iso: string): boolean => Date.parse(iso) <= now.getTime();
  const limits = seen === undefined ? null : {
    ...seen,
    stale: now.getTime() - Date.parse(seen.readAt) > STALE_AFTER_SECONDS * MS_PER_SECOND,
    fiveHourReset: hasPassed(seen.fiveHour.resetsAt),
    weekReset: hasPassed(seen.week.resetsAt),
  };
  return { limits, weeks: endedWeeks(db, now) };
}
