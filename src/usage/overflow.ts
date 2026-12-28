import type { DatabaseSync } from 'node:sqlite';
import { sameSpendWindow, spendWindow } from './credit-window.js';
import type { SpendTerms } from './credit-window.js';

export const OVERFLOW_RUN_BUDGET_USD = 10;
export const OVERFLOW_CAP_STAGE = 'overflow_cap';
const MONTH_LOOKBACK_MS = 32 * 24 * 60 * 60 * 1000;
const CENTS_PER_DOLLAR = 100;

export type OverflowProvider = 'anthropic' | 'openrouter';

interface EventRow {
  id: number;
  ts: string;
  payload: string;
}

interface OverflowCharge {
  ts: Date;
  costUsd: number;
  reserved: boolean;
}

function rowsSince(db: DatabaseSync, kind: string, since: Date): EventRow[] {
  return db.prepare('SELECT id, ts, payload FROM events WHERE kind = ? AND ts >= ? ORDER BY id').all(kind, since.toISOString()) as unknown as EventRow[];
}

function asRecord(payload: unknown): Record<string, unknown> {
  return typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {};
}

function payloadsThisWindow(db: DatabaseSync, kind: string, now: Date, tz: string, terms: SpendTerms): unknown[] {
  return rowsSince(db, kind, spendWindow(now, tz, terms).startsAt)
    .filter((row) => sameSpendWindow(new Date(row.ts), now, tz, terms))
    .map((row) => JSON.parse(row.payload) as unknown);
}

function costOf(payload: Record<string, unknown>): number {
  const cost = payload['costUsd'];
  return typeof cost === 'number' && Number.isFinite(cost) && cost > 0 ? cost : 0;
}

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
    if (payload['reconciled'] !== true) byRun.set(runId, charge);
    else if (existing !== undefined) byRun.set(runId, { ...charge, ts: existing.ts });
  }
  return [...byRun.values()];
}

export function overflowSpentThisMonth(db: DatabaseSync, now: Date, tz: string, provider: OverflowProvider, terms: SpendTerms): number {
  return chargePerRun(rowsSince(db, 'overflow_run', spendWindow(now, tz, terms).startsAt), provider)
    .filter((charge) => sameSpendWindow(charge.ts, now, tz, terms))
    .reduce<number>((sum, charge) => sum + charge.costUsd, 0);
}

export function overflowSpentSince(db: DatabaseSync, since: Date, now: Date): number {
  return chargePerRun(rowsSince(db, 'overflow_run', new Date(now.getTime() - MONTH_LOOKBACK_MS)))
    .filter((charge) => charge.ts >= since && charge.ts <= now)
    .reduce<number>((sum, charge) => sum + charge.costUsd, 0);
}

export function overflowCapLoggedThisMonth(db: DatabaseSync, now: Date, tz: string, provider: OverflowProvider, terms: SpendTerms): boolean {
  return payloadsThisWindow(db, 'error', now, tz, terms).some((payload) => {
    const record = asRecord(payload);
    return record['stage'] === OVERFLOW_CAP_STAGE && providerOf(record) === provider;
  });
}

function floorCents(usd: number): number {
  return Math.floor(usd * CENTS_PER_DOLLAR) / CENTS_PER_DOLLAR;
}

export function remainingRunBudgetUsd(grantedUsd: number, spentUsd: number): number {
  return floorCents(grantedUsd - spentUsd);
}

export function runBudgetUsd(monthlyCapUsd: number, spentThisMonthUsd: number): number {
  return floorCents(Math.min(OVERFLOW_RUN_BUDGET_USD, monthlyCapUsd - spentThisMonthUsd));
}
