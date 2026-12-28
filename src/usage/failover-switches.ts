import type { DatabaseSync } from 'node:sqlite';
import { sameSpendWindow } from './credit-window.js';
import type { SpendTerms } from './credit-window.js';
import type { OverflowProvider } from './overflow.js';

export interface ProviderSwitch {
  on: boolean;
  untilMs: number | undefined;
}

const DEFAULT_ON: Record<OverflowProvider, boolean> = { anthropic: true, openrouter: true };
const OFF: ProviderSwitch = { on: false, untilMs: undefined };

function storedSwitch(db: DatabaseSync, provider: OverflowProvider): ProviderSwitch {
  const row = db.prepare('SELECT is_on, until_ms FROM failover_switches WHERE provider = ?').get(provider);
  if (row === undefined) return { on: DEFAULT_ON[provider], untilMs: undefined };
  const untilMs = row['until_ms'] === null ? undefined : Number(row['until_ms']);
  return { on: row['is_on'] === 1, untilMs };
}

export function readProviderSwitch(db: DatabaseSync, provider: OverflowProvider, now: Date): ProviderSwitch {
  let stored: ProviderSwitch;
  try {
    stored = storedSwitch(db, provider);
  } catch {
    return OFF;
  }
  if (!stored.on) return OFF;
  if (stored.untilMs !== undefined && stored.untilMs <= now.getTime()) return OFF;
  return stored;
}

export function writeProviderSwitch(db: DatabaseSync, provider: OverflowProvider, on: boolean, untilMs: number | undefined, now: Date): void {
  db.prepare(
    'INSERT INTO failover_switches (provider, is_on, until_ms, exhausted_month, set_at) VALUES (?, ?, ?, NULL, ?) ON CONFLICT(provider) DO UPDATE SET is_on = excluded.is_on, until_ms = excluded.until_ms, exhausted_month = NULL, limit_until_ms = NULL, set_at = excluded.set_at',
  ).run(provider, on ? 1 : 0, untilMs ?? null, now.toISOString());
}

const CALENDAR_MONTH = /^\d{4}-\d{2}$/;

function exhaustedAt(stored: string): Date {
  return new Date(CALENDAR_MONTH.test(stored) ? `${stored}-01T12:00:00Z` : stored);
}

export function markCreditExhausted(db: DatabaseSync, provider: OverflowProvider, now: Date): void {
  db.prepare(
    'INSERT INTO failover_switches (provider, is_on, until_ms, exhausted_month, set_at) VALUES (?, ?, NULL, ?, ?) ON CONFLICT(provider) DO UPDATE SET exhausted_month = excluded.exhausted_month',
  ).run(provider, DEFAULT_ON[provider] ? 1 : 0, now.toISOString(), now.toISOString());
}

export function markSpendLimited(db: DatabaseSync, provider: OverflowProvider, now: Date): void {
  const nextMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  db.prepare(
    'INSERT INTO failover_switches (provider, is_on, until_ms, limit_until_ms, set_at) VALUES (?, ?, NULL, ?, ?) ON CONFLICT(provider) DO UPDATE SET limit_until_ms = excluded.limit_until_ms',
  ).run(provider, DEFAULT_ON[provider] ? 1 : 0, nextMonth, now.toISOString());
}

export function spendLimitedUntil(db: DatabaseSync, provider: OverflowProvider, now: Date): Date | undefined {
  const row = db.prepare('SELECT limit_until_ms FROM failover_switches WHERE provider = ?').get(provider);
  const until = row?.['limit_until_ms'];
  return typeof until === 'number' && until > now.getTime() ? new Date(until) : undefined;
}

export function isCreditExhausted(db: DatabaseSync, provider: OverflowProvider, now: Date, tz: string, terms: SpendTerms): boolean {
  try {
    const row = db.prepare('SELECT exhausted_month FROM failover_switches WHERE provider = ?').get(provider);
    const stored = row?.['exhausted_month'];
    return typeof stored === 'string' && sameSpendWindow(exhaustedAt(stored), now, tz, terms);
  } catch {
    return true;
  }
}
