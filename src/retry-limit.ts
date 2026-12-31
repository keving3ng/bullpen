import type { DatabaseSync } from 'node:sqlite';
import { errorMessage } from './errors.js';

const MAX_TRIES = 10_000;
const MAX_WITHIN_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_UNSAID_GIVE_UPS = 5;

export interface RetryLimit {
  tries: number;
  within: number;
  atLeast: number;
}

export interface RetryStore {
  db: DatabaseSync;
  now: () => Date;
  tellLost: (lost: string, tries: number) => Promise<void>;
  reportError: (message: string) => void;
}

export interface LimitedTry<T> {
  key: string;
  lost: string;
  limit: RetryLimit;
  isRetryable: (cause: unknown) => boolean;
  run: () => Promise<T>;
}

export type TryOutcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'refused'; cause: unknown }
  | { kind: 'again'; tries: number; cause: unknown; unsaid?: string }
  | { kind: 'gave_up'; tries: number; cause: unknown; unsaid?: string };

interface RetryCount {
  tries: number;
  firstFailedAt: number;
  unsaid: number;
}

function requireAttempt(attempt: Pick<LimitedTry<unknown>, 'key' | 'lost' | 'limit'>): void {
  const { key, lost, limit } = attempt;
  if (typeof key !== 'string' || key === '') throw new TypeError('a retry needs a key to count its tries under');
  if (typeof lost !== 'string' || lost.trim() === '') throw new TypeError('a retry needs a text that says what is lost when it gives up');
  if (!Number.isSafeInteger(limit?.tries) || limit.tries < 1 || limit.tries > MAX_TRIES)
    throw new TypeError(`a retry needs a limit of 1 to ${MAX_TRIES} tries`);
  if (!Number.isFinite(limit.within) || limit.within <= 0 || limit.within > MAX_WITHIN_MS)
    throw new TypeError('a retry needs a time limit of at most 7 days');
  if (!Number.isSafeInteger(limit.atLeast) || limit.atLeast < 1 || limit.atLeast > limit.tries)
    throw new TypeError('a retry needs a number of tries, at most its tries limit, that must be made before its time limit counts');
}

function readCount(store: RetryStore, key: string): RetryCount {
  const row = store.db.prepare('SELECT tries, first_failed_at, unsaid FROM retry_counts WHERE key = ?').get(key);
  if (row === undefined) return { tries: 0, firstFailedAt: store.now().getTime(), unsaid: 0 };
  return { tries: Number(row['tries']), firstFailedAt: Date.parse(String(row['first_failed_at'])), unsaid: Number(row['unsaid']) };
}

function saveCount(store: RetryStore, key: string, count: RetryCount): void {
  store.db
    .prepare(
      `INSERT INTO retry_counts (key, tries, first_failed_at, unsaid) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET tries = excluded.tries, unsaid = excluded.unsaid`,
    )
    .run(key, count.tries, new Date(count.firstFailedAt).toISOString(), count.unsaid);
}

export function triesSoFar(db: DatabaseSync, key: string): number {
  const row = db.prepare('SELECT tries FROM retry_counts WHERE key = ?').get(key);
  return row === undefined ? 0 : Number(row['tries']);
}

export function failingSince(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare('SELECT first_failed_at FROM retry_counts WHERE key = ?').get(key);
  return row === undefined ? undefined : String(row['first_failed_at']);
}

export function forgetRetry(db: DatabaseSync, key: string): void {
  db.prepare('DELETE FROM retry_counts WHERE key = ?').run(key);
}

async function giveUp<T>(store: RetryStore, attempt: LimitedTry<T>, count: RetryCount, cause: unknown): Promise<TryOutcome<T>> {
  const { key, lost } = attempt;
  try {
    await store.tellLost(lost, count.tries);
  } catch (error) {
    const unsaid = errorMessage(error);
    const failedTells = count.unsaid + 1;
    if (failedTells < MAX_UNSAID_GIVE_UPS) {
      saveCount(store, key, { ...count, unsaid: failedTells });
      return { kind: 'again', tries: count.tries, cause, unsaid };
    }
    forgetRetry(store.db, key);
    store.reportError(`gave up on ${key} after ${count.tries} tries and could not say so ${failedTells} times: ${lost} (${unsaid})`);
    return { kind: 'gave_up', tries: count.tries, cause, unsaid };
  }
  forgetRetry(store.db, key);
  return { kind: 'gave_up', tries: count.tries, cause };
}

export async function tryWithLimit<T>(store: RetryStore, attempt: LimitedTry<T>): Promise<TryOutcome<T>> {
  requireAttempt(attempt);
  const { key, limit } = attempt;
  let cause: unknown;
  try {
    const value = await attempt.run();
    forgetRetry(store.db, key);
    return { kind: 'ok', value };
  } catch (error) {
    cause = error;
  }
  if (!attempt.isRetryable(cause)) {
    forgetRetry(store.db, key);
    return { kind: 'refused', cause };
  }
  const before = readCount(store, key);
  const count = { ...before, tries: before.tries + 1 };
  saveCount(store, key, count);
  const isOverTime = store.now().getTime() - count.firstFailedAt >= limit.within;
  const isTimeUp = isOverTime && count.tries >= limit.atLeast;
  if (count.tries < limit.tries && !isTimeUp) return { kind: 'again', tries: count.tries, cause };
  return giveUp(store, attempt, count, cause);
}
