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

export function sameCreditWindow(a: Date, b: Date, tz: string, resetDay: number): boolean {
  return creditWindow(a, tz, resetDay).key === creditWindow(b, tz, resetDay).key;
}
