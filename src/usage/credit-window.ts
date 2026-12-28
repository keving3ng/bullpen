import { localParts } from '../scheduler/schedule.js';

export interface CreditWindow {
  key: string;
  from: string;
  to: string;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function isoDay(utcMs: number): string {
  const day = new Date(utcMs);
  return `${day.getUTCFullYear()}-${pad(day.getUTCMonth() + 1)}-${pad(day.getUTCDate())}`;
}

export function creditWindow(at: Date, tz: string, resetDay: number): CreditWindow {
  const parts = localParts(at, tz);
  const startMonthIndex = parts.day < resetDay ? parts.month - 2 : parts.month - 1;
  const start = Date.UTC(parts.year, startMonthIndex, resetDay);
  const startDay = new Date(start);
  const end = Date.UTC(startDay.getUTCFullYear(), startDay.getUTCMonth() + 1, resetDay - 1);
  return { key: `${startDay.getUTCFullYear()}-${pad(startDay.getUTCMonth() + 1)}`, from: isoDay(start), to: isoDay(end) };
}

export interface GrantPeriod {
  start: Date;
  end: Date;
}

export interface SpendTerms {
  resetDay: number;
  grant?: GrantPeriod | undefined;
}

export interface SpendWindow extends CreditWindow {
  startsAt: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function monthsAfter(from: Date, months: number): Date {
  const year = from.getUTCFullYear();
  const month = from.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const moved = new Date(from.getTime());
  moved.setUTCFullYear(year, month, Math.min(from.getUTCDate(), lastDay));
  return moved;
}

function localDay(at: Date, tz: string): number {
  const parts = localParts(at, tz);
  return Date.UTC(parts.year, parts.month - 1, parts.day);
}

function periodBetween(startsAt: Date, endsAt: Date, tz: string): SpendWindow {
  return { key: `grant:${startsAt.toISOString()}`, startsAt, from: isoDay(localDay(startsAt, tz)), to: isoDay(localDay(endsAt, tz) - DAY_MS) };
}

function grantWindow(at: Date, tz: string, grant: GrantPeriod): SpendWindow {
  if (at < grant.end) return periodBetween(grant.start, grant.end, tz);
  let months = 0;
  while (monthsAfter(grant.end, months + 1) <= at) months += 1;
  return periodBetween(monthsAfter(grant.end, months), monthsAfter(grant.end, months + 1), tz);
}

export function spendWindow(at: Date, tz: string, terms: SpendTerms): SpendWindow {
  if (terms.grant !== undefined && at >= terms.grant.start) return grantWindow(at, tz, terms.grant);
  const calendar = creditWindow(at, tz, terms.resetDay);
  return { ...calendar, startsAt: new Date(Date.parse(`${calendar.from}T00:00:00Z`) - DAY_MS) };
}

export function sameSpendWindow(a: Date, b: Date, tz: string, terms: SpendTerms): boolean {
  return spendWindow(a, tz, terms).key === spendWindow(b, tz, terms).key;
}
