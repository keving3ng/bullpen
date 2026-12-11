import type { DatabaseSync } from 'node:sqlite';
import { localParts } from '../scheduler/schedule.js';
import { isCreditExhausted, readProviderSwitch } from './failover-switches.js';
import { overflowSpentThisMonth, runBudgetUsd } from './overflow.js';
import type { OverflowProvider } from './overflow.js';
import type { PacerDenial } from './pacer.js';

/**
 * BULLPEN-159: the usage failover chain. A start the subscription refuses for a usage reason may run on the plan's
 * API credit (tier 2, `anthropic`), and, for a ticket Kevin names in his own turn while the switch is on, on
 * OpenRouter (tier 3, `openrouter`). This module answers "is the tier open and how much may a run spend"; the key
 * read and the dispatch rules live in the supervisor.
 */

/** Claude Code's Anthropic-compatible OpenRouter endpoint (no /v1). */
export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api';

/**
 * Refusals that mean "the subscription has no room": a pause, the five-hour warning, the five-hour ceiling or hard
 * ceiling (`daytime_reserve`) and the weekly pace or hard ceiling (`weekly_reserve`). `concurrency` is not one, and
 * neither is `stale_usage`: with usage unknown the subscription may well have room, so it stays a refusal.
 */
const USAGE_REASONS: readonly PacerDenial[] = ['usage_paused', 'usage_warning', 'daytime_reserve', 'weekly_reserve'];

export function isSubscriptionUsageRefusal(reason: PacerDenial): boolean {
  return USAGE_REASONS.includes(reason);
}

/** Monthly caps per provider (BULLPEN_API_CREDIT_MONTHLY_USD, BULLPEN_OPENROUTER_MONTHLY_USD); 0 turns a tier off. */
export interface FailoverCaps {
  apiCreditMonthlyUsd: number;
  openrouterMonthlyUsd: number;
}

function monthlyCapOf(caps: FailoverCaps, provider: OverflowProvider): number {
  return provider === 'anthropic' ? caps.apiCreditMonthlyUsd : caps.openrouterMonthlyUsd;
}

/**
 * Why a tier is closed: no cap configured, Kevin's switch is off, this month's cap is used up, or the provider said
 * its credit is used up this month.
 */
export type TierClosed = 'cap_unset' | 'switched_off' | 'cap_reached' | 'credit_exhausted';

export type TierVerdict = { open: true; budgetUsd: number } | { open: false; closed: TierClosed; spentUsd: number; capUsd: number };

export interface TierQuery {
  db: DatabaseSync;
  caps: FailoverCaps;
  provider: OverflowProvider;
  now: Date;
  tz: string;
}

/** Whether `provider` may take a new run now, and its budget: $10, or what is left of the month when less. */
export function tierVerdict(query: TierQuery): TierVerdict {
  const capUsd = monthlyCapOf(query.caps, query.provider);
  const spentUsd = overflowSpentThisMonth(query.db, query.now, query.tz, query.provider);
  if (capUsd <= 0) return { open: false, closed: 'cap_unset', spentUsd, capUsd };
  if (!readProviderSwitch(query.db, query.provider, query.now).on) return { open: false, closed: 'switched_off', spentUsd, capUsd };
  if (isCreditExhausted(query.db, query.provider, query.now, query.tz)) return { open: false, closed: 'credit_exhausted', spentUsd, capUsd };
  const budgetUsd = runBudgetUsd(capUsd, spentUsd);
  if (budgetUsd <= 0) return { open: false, closed: 'cap_reached', spentUsd, capUsd };
  return { open: true, budgetUsd };
}

/** HH:MM in BULLPEN_TZ. */
export function clockTime(at: Date, tz: string): string {
  const parts = localParts(at, tz);
  return `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
}

function money(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

function switchWords(query: TierQuery): string {
  const state = readProviderSwitch(query.db, query.provider, query.now);
  if (!state.on) return 'off';
  if (isCreditExhausted(query.db, query.provider, query.now, query.tz)) return 'on but its credit ran out this month';
  return state.untilMs === undefined ? 'on' : `on until ${clockTime(new Date(state.untilMs), query.tz)}`;
}

function tierLine(query: TierQuery): string {
  const capUsd = monthlyCapOf(query.caps, query.provider);
  const spent = money(overflowSpentThisMonth(query.db, query.now, query.tz, query.provider));
  const cap = capUsd <= 0 ? 'with no cap set, so unused' : `of ${money(capUsd)}`;
  return `${switchWords(query)}, ${spent} ${cap} this month`;
}

/** One plain line on both tiers for the morning brief and Leon: switch state and this month's spend against the cap. */
export function failoverStatusLine(db: DatabaseSync, caps: FailoverCaps, now: Date, tz: string): string {
  const base = { db, caps, now, tz };
  return `Backup billing: API credit ${tierLine({ ...base, provider: 'anthropic' })}; OpenRouter ${tierLine({ ...base, provider: 'openrouter' })}.`;
}
