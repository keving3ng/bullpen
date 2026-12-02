import type { DatabaseSync } from 'node:sqlite';
import { localParts } from '../scheduler/schedule.js';

/** Per-run spend limit for an overflow (API-key) run, passed to `claude -p --max-budget-usd`. */
export const OVERFLOW_RUN_BUDGET_USD = 10;
/** Soft cap on overflow spend per local month (BULLPEN_TZ). */
export const OVERFLOW_MONTHLY_CAP_USD = 90;
/** `stage` of the `error` event logged the first time the cap refuses in a local month. */
export const OVERFLOW_CAP_STAGE = 'overflow_cap';
/** Only events this recent can fall in the current local month (a month is at most 31 days, plus TZ slack). */
const MONTH_LOOKBACK_MS = 32 * 24 * 60 * 60 * 1000;
const CENTS_PER_DOLLAR = 100;

interface EventRow {
  ts: string;
  payload: string;
}

function sameLocalMonth(a: Date, b: Date, tz: string): boolean {
  const left = localParts(a, tz);
  const right = localParts(b, tz);
  return left.year === right.year && left.month === right.month;
}

/** Payloads of `kind` events from `now`'s local month. */
function payloadsThisMonth(db: DatabaseSync, kind: string, now: Date, tz: string): unknown[] {
  const since = new Date(now.getTime() - MONTH_LOOKBACK_MS).toISOString();
  const rows = db.prepare('SELECT ts, payload FROM events WHERE kind = ? AND ts >= ?').all(kind, since) as unknown as EventRow[];
  return rows.filter((row) => sameLocalMonth(new Date(row.ts), now, tz)).map((row) => JSON.parse(row.payload) as unknown);
}

function costOf(payload: unknown): number {
  if (typeof payload !== 'object' || payload === null) return 0;
  const cost = (payload as Record<string, unknown>)['costUsd'];
  return typeof cost === 'number' && Number.isFinite(cost) && cost > 0 ? cost : 0;
}

/** Sum of finished overflow runs' `costUsd` (`overflow_run` events) in `now`'s local month. */
export function overflowSpentThisMonth(db: DatabaseSync, now: Date, tz: string): number {
  return payloadsThisMonth(db, 'overflow_run', now, tz).reduce<number>((sum, payload) => sum + costOf(payload), 0);
}

/** True once an `overflow_cap` error event has been logged in `now`'s local month. */
export function overflowCapLoggedThisMonth(db: DatabaseSync, now: Date, tz: string): boolean {
  return payloadsThisMonth(db, 'error', now, tz).some((payload) => {
    if (typeof payload !== 'object' || payload === null) return false;
    return (payload as Record<string, unknown>)['stage'] === OVERFLOW_CAP_STAGE;
  });
}

/** Each run in flight reserves a full run budget: its cost is only known when it ends. */
export function overflowCommittedUsd(spentUsd: number, inFlightRuns: number): number {
  return spentUsd + inFlightRuns * OVERFLOW_RUN_BUDGET_USD;
}

export function isUnderOverflowCap(committedUsd: number): boolean {
  return committedUsd < OVERFLOW_MONTHLY_CAP_USD;
}

/** What a run may still spend of its budget, rounded down to whole cents. */
export function remainingRunBudgetUsd(spentUsd: number): number {
  const remaining = OVERFLOW_RUN_BUDGET_USD - spentUsd;
  return Math.floor(remaining * CENTS_PER_DOLLAR) / CENTS_PER_DOLLAR;
}
