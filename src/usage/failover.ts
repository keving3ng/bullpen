import type { DatabaseSync } from 'node:sqlite';
import { localParts } from '../scheduler/schedule.js';
import { spendWindow } from './credit-window.js';
import type { CreditWindow, GrantPeriod, SpendTerms } from './credit-window.js';
import { isCreditExhausted, readProviderSwitch, spendLimitedUntil } from './failover-switches.js';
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
  apiCreditReserveUsd?: number;
  apiCreditGrant?: GrantPeriod | undefined;
}

export type SpendPurpose = 'ticket' | 'essential';

function monthlyCapOf(caps: FailoverCaps, provider: OverflowProvider): number {
  return provider === 'anthropic' ? caps.apiCreditMonthlyUsd : caps.openrouterMonthlyUsd;
}

function reservedUsdOf(caps: FailoverCaps, provider: OverflowProvider): number {
  return provider === 'anthropic' ? (caps.apiCreditReserveUsd ?? 0) : 0;
}

export function spendTermsOf(caps: FailoverCaps, provider: OverflowProvider): SpendTerms {
  if (provider !== 'anthropic') return { resetDay: 1 };
  return { resetDay: caps.apiCreditResetDay ?? 1, grant: caps.apiCreditGrant };
}

export interface TierSpend {
  window: CreditWindow;
  spentUsd: number;
  capUsd: number;
}

export function tierSpend(db: DatabaseSync, caps: FailoverCaps, provider: OverflowProvider, now: Date, tz: string): TierSpend {
  const terms = spendTermsOf(caps, provider);
  const { key, from, to } = spendWindow(now, tz, terms);
  return { window: { key, from, to }, spentUsd: overflowSpentThisMonth(db, now, tz, provider, terms), capUsd: monthlyCapOf(caps, provider) };
}

export type TierClosed = 'cap_unset' | 'switched_off' | 'cap_reached' | 'credit_exhausted' | 'spend_limit';

export type TierVerdict =
  | { open: true; budgetUsd: number }
  | { open: false; closed: TierClosed; spentUsd: number; capUsd: number; reservedUsd?: number };

export interface TierQuery {
  db: DatabaseSync;
  caps: FailoverCaps;
  provider: OverflowProvider;
  purpose: SpendPurpose;
  now: Date;
  tz: string;
}

function refusalMarkOf(query: TierQuery): 'spend_limit' | 'credit_exhausted' | undefined {
  if (spendLimitedUntil(query.db, query.provider, query.now) !== undefined) return 'spend_limit';
  if (isCreditExhausted(query.db, query.provider, query.now, query.tz, spendTermsOf(query.caps, query.provider))) return 'credit_exhausted';
  return undefined;
}

export function tierVerdict(query: TierQuery): TierVerdict {
  const amountUsd = monthlyCapOf(query.caps, query.provider);
  const reservedUsd = query.purpose === 'ticket' ? reservedUsdOf(query.caps, query.provider) : 0;
  const capUsd = Math.max(amountUsd - reservedUsd, 0);
  const spentUsd = overflowSpentThisMonth(query.db, query.now, query.tz, query.provider, spendTermsOf(query.caps, query.provider));
  const closed = (why: TierClosed): TierVerdict => ({ open: false, closed: why, spentUsd, capUsd, ...(reservedUsd > 0 ? { reservedUsd } : {}) });
  if (amountUsd <= 0) return closed('cap_unset');
  if (!readProviderSwitch(query.db, query.provider, query.now).on) return closed('switched_off');
  const mark = refusalMarkOf(query);
  if (mark !== undefined) return closed(mark);
  const budgetUsd = runBudgetUsd(capUsd, spentUsd);
  if (budgetUsd <= 0) return closed('cap_reached');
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
  const limitedUntil = spendLimitedUntil(query.db, query.provider, query.now);
  if (limitedUntil !== undefined) return `on but blocked by the monthly spend limit until ${shortDay(limitedUntil.toISOString().slice(0, 10))}`;
  if (isCreditExhausted(query.db, query.provider, query.now, query.tz, spendTermsOf(query.caps, query.provider))) return `on but its credit ran out ${periodWords(query)}`;
  return state.untilMs === undefined ? 'on' : `on until ${clockTime(new Date(state.untilMs), query.tz, query.now)}`;
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function shortDay(isoDay: string): string {
  const [, month, day] = isoDay.split('-').map(Number);
  return `${MONTH_NAMES[(month ?? 1) - 1] ?? ''} ${day ?? ''}`;
}

function periodWords(query: TierQuery): string {
  const terms = spendTermsOf(query.caps, query.provider);
  if (terms.resetDay === 1 && terms.grant === undefined) return 'this month';
  const window = spendWindow(query.now, query.tz, terms);
  const ends = terms.grant !== undefined && query.now < terms.grant.end ? 'grant ends' : 'renews';
  return `since ${shortDay(window.from)} (${ends} ${shortDay(nextDay(window.to))})`;
}

function nextDay(isoDay: string): string {
  return new Date(Date.parse(`${isoDay}T00:00:00Z`) + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function tierLine(query: TierQuery): string {
  const { spentUsd, capUsd } = tierSpend(query.db, query.caps, query.provider, query.now, query.tz);
  const cap = capUsd <= 0 ? 'with no cap set, so unused' : `of ${money(capUsd)}`;
  const reservedUsd = reservedUsdOf(query.caps, query.provider);
  const reserved = reservedUsd > 0 && capUsd > 0 ? `, ${money(Math.min(reservedUsd, capUsd))} of it kept for essentials` : '';
  return `${switchWords(query)}, ${money(spentUsd)} ${cap} ${periodWords(query)}${reserved}`;
}

export function failoverStatusLine(db: DatabaseSync, caps: FailoverCaps, now: Date, tz: string): string {
  const base = { db, caps, now, tz, purpose: 'essential' as const };
  return `Backup billing: API credit ${tierLine({ ...base, provider: 'anthropic' })}; OpenRouter ${tierLine({ ...base, provider: 'openrouter' })}.`;
}
