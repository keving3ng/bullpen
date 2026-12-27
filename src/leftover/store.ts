import type { DatabaseSync } from 'node:sqlite';
import type { Reading } from './rule.js';

const ATTEMPT_LIMIT = 3;

export interface Attempts {
  spent(ticketId: string): boolean;
  start(ticketId: string): void;
  finish(ticketId: string): void;
  forgive(ticketId: string): void;
}

export function sqliteAttempts(db: DatabaseSync): Attempts {
  return {
    spent: (ticketId) => {
      const row = db.prepare('SELECT attempts, finished FROM chatgpt_attempts WHERE ticket = ?').get(ticketId);
      return row !== undefined && (Number(row['finished']) === 1 || Number(row['attempts']) >= ATTEMPT_LIMIT);
    },
    start: (ticketId) => {
      db.prepare('INSERT INTO chatgpt_attempts (ticket, attempts) VALUES (?, 1) ON CONFLICT(ticket) DO UPDATE SET attempts = attempts + 1').run(ticketId);
    },
    forgive: (ticketId) => {
      db.prepare('UPDATE chatgpt_attempts SET attempts = attempts - 1 WHERE ticket = ?').run(ticketId);
    },
    finish: (ticketId) => {
      db.prepare('UPDATE chatgpt_attempts SET finished = 1 WHERE ticket = ?').run(ticketId);
    },
  };
}

export function isSwitchedOff(db: DatabaseSync): boolean {
  return db.prepare('SELECT 1 FROM chatgpt_off').get() !== undefined;
}

export function setSwitchedOff(db: DatabaseSync, off: boolean, now: Date): void {
  if (!off) {
    db.prepare('DELETE FROM chatgpt_off').run();
    return;
  }
  db.prepare('INSERT OR IGNORE INTO chatgpt_off (id, set_at) VALUES (1, ?)').run(now.toISOString());
}

export interface LimitsSeen {
  fiveHour: { usedPercent: number; resetsAt: string };
  week: { usedPercent: number; resetsAt: string };
  readAt: string;
}

const MS_PER_SECOND = 1000;

export function saveReading(db: DatabaseSync, reading: Reading, now: Date): void {
  db.prepare('INSERT OR REPLACE INTO chatgpt_reading (id, week_used, week_resets_at, window_used, window_resets_at, read_at) VALUES (1, ?, ?, ?, ?, ?)')
    .run(reading.weekUsed, reading.weekResetsAt, reading.windowUsed, reading.windowResetsAt, now.toISOString());
}

export function lastReading(db: DatabaseSync): LimitsSeen | undefined {
  const row = db.prepare('SELECT * FROM chatgpt_reading').get();
  if (row === undefined) return undefined;
  const limit = (used: string, resetsAt: string): LimitsSeen['week'] =>
    ({ usedPercent: Number(row[used]), resetsAt: new Date(Number(row[resetsAt]) * MS_PER_SECOND).toISOString() });
  return { fiveHour: limit('window_used', 'window_resets_at'), week: limit('week_used', 'week_resets_at'), readAt: String(row['read_at']) };
}
