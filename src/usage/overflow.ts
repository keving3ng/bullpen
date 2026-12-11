import type { DatabaseSync } from 'node:sqlite';
import { localParts } from '../scheduler/schedule.js';

/** Per-run spend limit for an overflow (off-subscription) run, passed to `claude -p --max-budget-usd`. */
export const OVERFLOW_RUN_BUDGET_USD = 10;
/** `stage` of the `error` event logged the first time the cap refuses in a local month. */
export const OVERFLOW_CAP_STAGE = 'overflow_cap';
/** Only events this recent can fall in the current local month (a month is at most 31 days, plus TZ slack). */
const MONTH_LOOKBACK_MS = 32 * 24 * 60 * 60 * 1000;
const CENTS_PER_DOLLAR = 100;

/** BULLPEN-159: who an off-subscription run is billed to. `overflow_run` events without one are the plan's API credit. */
export type OverflowProvider = 'anthropic' | 'openrouter';

interface EventRow {
  id: number;
  ts: string;
  payload: string;
}

/** One `overflow_run` event: a reservation at run start, or the final cost at run end. */
interface OverflowCharge {
  ts: Date;
  costUsd: number;
  reserved: boolean;
}

function sameLocalMonth(a: Date, b: Date, tz: string): boolean {
  const left = localParts(a, tz);
  const right = localParts(b, tz);
  return left.year === right.year && left.month === right.month;
}

function recentRows(db: DatabaseSync, kind: string, now: Date): EventRow[] {
  const since = new Date(now.getTime() - MONTH_LOOKBACK_MS).toISOString();
  return db.prepare('SELECT id, ts, payload FROM events WHERE kind = ? AND ts >= ? ORDER BY id').all(kind, since) as unknown as EventRow[];
}

function asRecord(payload: unknown): Record<string, unknown> {
  return typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {};
}

/** Payloads of `kind` events from `now`'s local month. */
function payloadsThisMonth(db: DatabaseSync, kind: string, now: Date, tz: string): unknown[] {
  return recentRows(db, kind, now)
    .filter((row) => sameLocalMonth(new Date(row.ts), now, tz))
    .map((row) => JSON.parse(row.payload) as unknown);
}

function costOf(payload: Record<string, unknown>): number {
  const cost = payload['costUsd'];
  return typeof cost === 'number' && Number.isFinite(cost) && cost > 0 ? cost : 0;
}

/** The charge that counts for each run: its final cost when logged, else its start reservation (a crash leaves only that). */
function providerOf(payload: Record<string, unknown>): OverflowProvider {
  return payload['provider'] === 'openrouter' ? 'openrouter' : 'anthropic';
}

function chargePerRun(rows: EventRow[], provider?: OverflowProvider): OverflowCharge[] {
  const byRun = new Map<string, OverflowCharge>();
  for (const row of rows) {
    const payload = asRecord(JSON.parse(row.payload) as unknown);
    if (provider !== undefined && providerOf(payload) !== provider) continue;
    const runId = typeof payload['runId'] === 'string' ? payload['runId'] : `event:${row.id}`;
    const charge = { ts: new Date(row.ts), costUsd: costOf(payload), reserved: payload['reserved'] === true };
    const existing = byRun.get(runId);
    if (existing !== undefined && charge.reserved && !existing.reserved) continue;
    byRun.set(runId, charge);
  }
  return [...byRun.values()];
}

/**
 * One provider's overflow spend in `now`'s local month (BULLPEN_TZ): per run, the final `overflow_run` cost, or
 * the reservation logged at run start when the run has not (or never) logged its final cost.
 */
export function overflowSpentThisMonth(db: DatabaseSync, now: Date, tz: string, provider: OverflowProvider): number {
  return chargePerRun(recentRows(db, 'overflow_run', now), provider)
    .filter((charge) => sameLocalMonth(charge.ts, now, tz))
    .reduce<number>((sum, charge) => sum + charge.costUsd, 0);
}

/** Overflow spend of runs whose charge was logged in `[since, now]`, counted per run like the monthly total. */
export function overflowSpentSince(db: DatabaseSync, since: Date, now: Date): number {
  return chargePerRun(recentRows(db, 'overflow_run', now))
    .filter((charge) => charge.ts >= since && charge.ts <= now)
    .reduce<number>((sum, charge) => sum + charge.costUsd, 0);
}

/** True once an `overflow_cap` error event for `provider` has been logged in `now`'s local month. */
export function overflowCapLoggedThisMonth(db: DatabaseSync, now: Date, tz: string, provider: OverflowProvider): boolean {
  return payloadsThisMonth(db, 'error', now, tz).some((payload) => {
    const record = asRecord(payload);
    return record['stage'] === OVERFLOW_CAP_STAGE && providerOf(record) === provider;
  });
}

function floorCents(usd: number): number {
  return Math.floor(usd * CENTS_PER_DOLLAR) / CENTS_PER_DOLLAR;
}

/** What a run may still spend of the budget it was granted, rounded down to whole cents. */
export function remainingRunBudgetUsd(grantedUsd: number, spentUsd: number): number {
  return floorCents(grantedUsd - spentUsd);
}

/** BULLPEN-159: a new run's budget: $10, or what is left of the month's cap when that is less (whole cents). */
export function runBudgetUsd(monthlyCapUsd: number, spentThisMonthUsd: number): number {
  return floorCents(Math.min(OVERFLOW_RUN_BUDGET_USD, monthlyCapUsd - spentThisMonthUsd));
}
