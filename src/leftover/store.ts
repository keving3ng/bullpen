import type { DatabaseSync } from 'node:sqlite';
import type { Outcome } from './tick.js';

export const ATTEMPT_LIMIT = 3;

export type Result = Exclude<Outcome, { kind: 'stopped' }>;

export interface SavedResult {
  outcome: Result;
  noted: boolean;
}

export interface Attempts {
  spent(ticketId: string): boolean;
  start(ticketId: string): void;
  finish(ticketId: string): void;
  forgive(ticketId: string): void;
  saveResult(ticketId: string, outcome: Result, now: Date): void;
  savedResult(ticketId: string): SavedResult | undefined;
  hasSavedResults(): boolean;
  markNoted(ticketId: string): void;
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
      db.prepare('DELETE FROM chatgpt_results WHERE ticket = ?').run(ticketId);
    },
    saveResult: (ticketId, outcome, now) => {
      db.prepare('INSERT OR REPLACE INTO chatgpt_results (ticket, outcome, saved_at) VALUES (?, ?, ?)').run(ticketId, JSON.stringify(outcome), now.toISOString());
    },
    savedResult: (ticketId) => {
      const row = db.prepare('SELECT outcome, noted FROM chatgpt_results WHERE ticket = ?').get(ticketId);
      return row === undefined ? undefined : { outcome: JSON.parse(String(row['outcome'])) as Result, noted: Number(row['noted']) === 1 };
    },
    hasSavedResults: () => db.prepare('SELECT 1 FROM chatgpt_results').get() !== undefined,
    markNoted: (ticketId) => {
      db.prepare('UPDATE chatgpt_results SET noted = 1 WHERE ticket = ?').run(ticketId);
    },
  };
}

export function unsentChatgptResultTimes(db: DatabaseSync): string[] {
  return db.prepare('SELECT saved_at FROM chatgpt_results').all().map((row) => String(row['saved_at']));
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
