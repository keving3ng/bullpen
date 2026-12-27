import type { DatabaseSync } from 'node:sqlite';
import { localParts } from '../scheduler/schedule.js';
import { creditWindow } from './credit-window.js';
import type { CreditWindow } from './credit-window.js';
import { isCreditExhausted, readProviderSwitch } from './failover-switches.js';
import { overflowSpentThisMonth, runBudgetUsd } from './overflow.js';
import type { OverflowProvider } from './overflow.js';
import type { PacerDenial } from './pacer.js';

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api';

const USAGE_REASONS: readonly PacerDenial[] = ['usage_paused', 'usage_warning', 'daytime_reserve', 'weekly_reserve'];

export function isSubscriptionUsageRefusal(reason: PacerDenial): boolean {
  return USAGE_REASONS.includes(reason);
}

export interface FailoverCaps {
  apiCreditMonthlyUsd: number;
  openrouterMonthlyUsd: number;
  apiCreditResetDay?: number;
}

function monthlyCapOf(caps: FailoverCaps, provider: OverflowProvider): number {
  return provider === 'anthropic' ? caps.apiCreditMonthlyUsd : caps.openrouterMonthlyUsd;
}

export function resetDayOf(caps: FailoverCaps, provider: OverflowProvider): number {
  return provider === 'anthropic' ? (caps.apiCreditResetDay ?? 1) : 1;
}

export interface TierSpend {
  window: CreditWindow;
  spentUsd: number;
  capUsd: number;
}

export function tierSpend(db: DatabaseSync, caps: FailoverCaps, provider: OverflowProvider, now: Date, tz: string): TierSpend {
  const resetDay = resetDayOf(caps, provider);
  return { window: creditWindow(now, tz, resetDay), spentUsd: overflowSpentThisMonth(db, now, tz, provider, resetDay), capUsd: monthlyCapOf(caps, provider) };
}

export type TierClosed = 'cap_unset' | 'switched_off' | 'cap_reached' | 'credit_exhausted';

export type TierVerdict = { open: true; budgetUsd: number } | { open: false; closed: TierClosed; spentUsd: number; capUsd: number };

export interface TierQuery {
  db: DatabaseSync;
  caps: FailoverCaps;
  provider: OverflowProvider;
  now: Date;
  tz: string;
}

export function tierVerdict(query: TierQuery): TierVerdict {
  const resetDay = resetDayOf(query.caps, query.provider);
  const capUsd = monthlyCapOf(query.caps, query.provider);
  const spentUsd = overflowSpentThisMonth(query.db, query.now, query.tz, query.provider, resetDay);
  if (capUsd <= 0) return { open: false, closed: 'cap_unset', spentUsd, capUsd };
  if (!readProviderSwitch(query.db, query.provider, query.now).on) return { open: false, closed: 'switched_off', spentUsd, capUsd };
  if (isCreditExhausted(query.db, query.provider, query.now, query.tz, resetDay)) return { open: false, closed: 'credit_exhausted', spentUsd, capUsd };
  const budgetUsd = runBudgetUsd(capUsd, spentUsd);
  if (budgetUsd <= 0) return { open: false, closed: 'cap_reached', spentUsd, capUsd };
  return { open: true, budgetUsd };
}

export function clockTime(at: Date, tz: string, now?: Date): string {
  const parts = localParts(at, tz);
  const time = `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
  if (now === undefined) return time;
  const today = localParts(now, tz);
  if (parts.year === today.year && parts.month === today.month && parts.day === today.day) return time;
  const weekday = `${parts.weekday.charAt(0).toUpperCase()}${parts.weekday.slice(1)}`;
  return `${weekday} ${time}`;
}

function money(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

function switchWords(query: TierQuery): string {
  const state = readProviderSwitch(query.db, query.provider, query.now);
  if (!state.on) return 'off';
  if (isCreditExhausted(query.db, query.provider, query.now, query.tz, resetDayOf(query.caps, query.provider))) return `on but its credit ran out ${periodWords(query)}`;
  return state.untilMs === undefined ? 'on' : `on until ${clockTime(new Date(state.untilMs), query.tz, query.now)}`;
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function shortDay(isoDay: string): string {
  const [, month, day] = isoDay.split('-').map(Number);
  return `${MONTH_NAMES[(month ?? 1) - 1] ?? ''} ${day ?? ''}`;
}

function periodWords(query: TierQuery): string {
  const resetDay = resetDayOf(query.caps, query.provider);
  if (resetDay === 1) return 'this month';
  const window = creditWindow(query.now, query.tz, resetDay);
  return `since ${shortDay(window.from)} (renews ${shortDay(nextDay(window.to))})`;
}

function nextDay(isoDay: string): string {
  return new Date(Date.parse(`${isoDay}T00:00:00Z`) + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function tierLine(query: TierQuery): string {
  const { spentUsd, capUsd } = tierSpend(query.db, query.caps, query.provider, query.now, query.tz);
  const cap = capUsd <= 0 ? 'with no cap set, so unused' : `of ${money(capUsd)}`;
  return `${switchWords(query)}, ${money(spentUsd)} ${cap} ${periodWords(query)}`;
}

export function failoverStatusLine(db: DatabaseSync, caps: FailoverCaps, now: Date, tz: string): string {
  const base = { db, caps, now, tz };
  return `Backup billing: API credit ${tierLine({ ...base, provider: 'anthropic' })}; OpenRouter ${tierLine({ ...base, provider: 'openrouter' })}.`;
}
