import { rounded, UNKNOWN } from './shipped.js';
import type { Flow } from './flow.js';
import type { Known, ShippedChange } from './shipped.js';

const WEEKS_SHOWN = 4;
const DAYS_PER_WEEK = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const SUMMARY_DECIMALS = 10_000;

export interface Measure {
  value: Known<number>;
  known: number;
}

export interface Week {
  from: string;
  to: string;
  shipped: number;
  idea_to_live_hours: Measure;
  waiting_on_kevin_hours_per_change: Measure;
  reworked_share: Measure;
  claude_cost_usd_per_change: Measure;
}

export interface Day {
  day: string;
  changes: ShippedChange[];
}

export interface HistoryFeed {
  generated_at: string;
  time_zone: string;
  days: Day[];
  weeks: Week[];
  flow: Flow;
}

function dayIn(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function addDays(day: string, delta: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + delta * DAY_MS).toISOString().slice(0, 10);
}

function measure(values: Known<number>[], summarize: (known: number[]) => number): Measure {
  const known = values.filter((value): value is number => value !== UNKNOWN);
  return { value: known.length === 0 ? UNKNOWN : rounded(summarize(known), SUMMARY_DECIMALS), known: known.length };
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function average(values: number[]): number {
  return sum(values) / values.length;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const upper = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const lower = sorted[Math.ceil(sorted.length / 2) - 1] ?? 0;
  return (lower + upper) / 2;
}

function ifHalfKnown(result: Measure, shipped: number): Measure {
  return result.known * 2 < shipped ? { ...result, value: UNKNOWN } : result;
}

function weekOf(from: string, to: string, changes: ShippedChange[]): Week {
  return {
    from,
    to,
    shipped: changes.length,
    idea_to_live_hours: measure(changes.map((change) => change.idea_to_live_hours), median),
    waiting_on_kevin_hours_per_change: ifHalfKnown(measure(changes.map((change) => change.waiting_on_kevin_hours), average), changes.length),
    reworked_share: measure(changes.map((change) => (change.reworked === UNKNOWN ? UNKNOWN : Number(change.reworked))), average),
    claude_cost_usd_per_change: measure(changes.map((change) => change.claude_cost_usd), average),
  };
}

function weeksOf(days: Day[], today: string): Week[] {
  const first = days[0]?.day;
  if (first === undefined) return [];
  const weeks: Week[] = [];
  for (let index = 0; index < WEEKS_SHOWN; index += 1) {
    const to = addDays(today, -index * DAYS_PER_WEEK);
    if (to < first) break;
    const from = addDays(to, 1 - DAYS_PER_WEEK);
    weeks.push(weekOf(from, to, days.filter((entry) => entry.day >= from && entry.day <= to).flatMap((entry) => entry.changes)));
  }
  return weeks;
}

export function historyFeed(changes: ShippedChange[], flow: Flow, now: Date, timeZone: string): HistoryFeed {
  const byDay = new Map<string, ShippedChange[]>();
  for (const change of changes) {
    const day = dayIn(new Date(change.shipped_at), timeZone);
    byDay.set(day, [...(byDay.get(day) ?? []), change]);
  }
  const days = [...byDay].map(([day, entries]) => ({ day, changes: entries }));
  return { generated_at: now.toISOString(), time_zone: timeZone, days, weeks: weeksOf(days, dayIn(now, timeZone)), flow };
}
