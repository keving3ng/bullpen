import type { DatabaseSync } from 'node:sqlite';
import { sameCreditWindow } from './credit-window.js';
import type { OverflowProvider } from './overflow.js';

/**
 * BULLPEN-159: Kevin's switches for the off-subscription tiers, set only by his exact `/apicredit` and `/openrouter`
 * commands (src/failover-command.ts); Leon has no tool that changes them. With no row both are on. A timed switch
 * past its end reads as off. A switch that cannot be read reads as off (fail closed).
 * A provider that reported its credit used up stays closed for the rest of its credit window (src/usage/credit-window.ts,
 * BULLPEN-171), until Kevin's next command.
 */

export interface ProviderSwitch {
  on: boolean;
  /** Epoch ms when a timed `/openrouter on <N>h` ends; undefined when the switch has no end. */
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

/** The switch as it stands at `now`: an expired timed switch reads as off. */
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

/** Stores Kevin's choice; `untilMs` only for a timed on. Clears a recorded credit exhaustion. */
export function writeProviderSwitch(db: DatabaseSync, provider: OverflowProvider, on: boolean, untilMs: number | undefined, now: Date): void {
  db.prepare(
    'INSERT INTO failover_switches (provider, is_on, until_ms, exhausted_month, set_at) VALUES (?, ?, ?, NULL, ?) ON CONFLICT(provider) DO UPDATE SET is_on = excluded.is_on, until_ms = excluded.until_ms, exhausted_month = NULL, set_at = excluded.set_at',
  ).run(provider, on ? 1 : 0, untilMs ?? null, now.toISOString());
}

const CALENDAR_MONTH = /^\d{4}-\d{2}$/;

/**
 * When the provider's credit ran out, from `exhausted_month`. Marks stored before BULLPEN-171 are a calendar month
 * (`YYYY-MM`) and read as its first day (noon UTC: the 1st in BULLPEN_TZ too), so they last until the next reset day.
 */
function exhaustedAt(stored: string): Date {
  return new Date(CALENDAR_MONTH.test(stored) ? `${stored}-01T12:00:00Z` : stored);
}

/**
 * BULLPEN-159: the provider said its credit is used up; it stays closed for the rest of `now`'s credit window.
 * BULLPEN-171: `exhausted_month` holds the moment, not a window key, so changing the reset day keeps the mark.
 */
export function markCreditExhausted(db: DatabaseSync, provider: OverflowProvider, now: Date): void {
  db.prepare(
    'INSERT INTO failover_switches (provider, is_on, until_ms, exhausted_month, set_at) VALUES (?, ?, NULL, ?, ?) ON CONFLICT(provider) DO UPDATE SET exhausted_month = excluded.exhausted_month',
  ).run(provider, DEFAULT_ON[provider] ? 1 : 0, now.toISOString(), now.toISOString());
}

/** True when the provider reported its credit used up in `now`'s credit window. Unreadable: true (fail closed). */
export function isCreditExhausted(db: DatabaseSync, provider: OverflowProvider, now: Date, tz: string, resetDay: number): boolean {
  try {
    const row = db.prepare('SELECT exhausted_month FROM failover_switches WHERE provider = ?').get(provider);
    const stored = row?.['exhausted_month'];
    return typeof stored === 'string' && sameCreditWindow(exhaustedAt(stored), now, tz, resetDay);
  } catch {
    return true;
  }
}
