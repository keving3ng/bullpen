import type { DatabaseSync } from 'node:sqlite';
import { localParts } from '../scheduler/schedule.js';
import type { OverflowProvider } from './overflow.js';

/**
 * BULLPEN-159: Kevin's switches for the off-subscription tiers, set only by his exact `/apicredit` and `/openrouter`
 * commands (src/failover-command.ts); Leon has no tool that changes them. With no row both are on. A timed switch
 * past its end reads as off. A switch that cannot be read reads as off (fail closed).
 * A provider that reported its credit used up stays closed for the rest of the local month, until Kevin's next command.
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

function monthKey(now: Date, tz: string): string {
  const parts = localParts(now, tz);
  return `${parts.year}-${String(parts.month).padStart(2, '0')}`;
}

/** BULLPEN-159: the provider said its credit is used up; it stays closed for the rest of `now`'s local month. */
export function markCreditExhausted(db: DatabaseSync, provider: OverflowProvider, now: Date, tz: string): void {
  db.prepare(
    'INSERT INTO failover_switches (provider, is_on, until_ms, exhausted_month, set_at) VALUES (?, ?, NULL, ?, ?) ON CONFLICT(provider) DO UPDATE SET exhausted_month = excluded.exhausted_month',
  ).run(provider, DEFAULT_ON[provider] ? 1 : 0, monthKey(now, tz), now.toISOString());
}

/** True when the provider reported its credit used up this local month. Unreadable: true (fail closed). */
export function isCreditExhausted(db: DatabaseSync, provider: OverflowProvider, now: Date, tz: string): boolean {
  try {
    const row = db.prepare('SELECT exhausted_month FROM failover_switches WHERE provider = ?').get(provider);
    return row !== undefined && row['exhausted_month'] === monthKey(now, tz);
  } catch {
    return true;
  }
}
