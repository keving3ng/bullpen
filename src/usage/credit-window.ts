import { localParts } from '../scheduler/schedule.js';

/**
 * BULLPEN-171: the monthly window an off-subscription tier's cap and "credit used up" switch count over. It runs in
 * BULLPEN_TZ from `resetDay` (1-28, so every month has it) to the day before `resetDay` of the next month; day 1 is
 * the calendar month. The plan's API credit renews on Kevin's billing day (BULLPEN_API_CREDIT_RESET_DAY).
 */

export interface CreditWindow {
  /** `YYYY-MM` of the month the window starts in; with reset day 1 it is the calendar month. */
  key: string;
  /** First local day of the window, `YYYY-MM-DD`. */
  from: string;
  /** Last local day of the window (inclusive), `YYYY-MM-DD`. */
  to: string;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function isoDay(utcMs: number): string {
  const day = new Date(utcMs);
  return `${day.getUTCFullYear()}-${pad(day.getUTCMonth() + 1)}-${pad(day.getUTCDate())}`;
}

/** The window holding `at`'s local day. */
export function creditWindow(at: Date, tz: string, resetDay: number): CreditWindow {
  const parts = localParts(at, tz);
  // Before the reset day, the local day belongs to the window that started last month (Date.UTC wraps month 0).
  const startMonthIndex = parts.day < resetDay ? parts.month - 2 : parts.month - 1;
  const start = Date.UTC(parts.year, startMonthIndex, resetDay);
  const startDay = new Date(start);
  // Day `resetDay - 1` of the next month; day 0 is the last day of the start month.
  const end = Date.UTC(startDay.getUTCFullYear(), startDay.getUTCMonth() + 1, resetDay - 1);
  return { key: `${startDay.getUTCFullYear()}-${pad(startDay.getUTCMonth() + 1)}`, from: isoDay(start), to: isoDay(end) };
}

/** True when `a` and `b` fall in the same window. */
export function sameCreditWindow(a: Date, b: Date, tz: string, resetDay: number): boolean {
  return creditWindow(a, tz, resetDay).key === creditWindow(b, tz, resetDay).key;
}
