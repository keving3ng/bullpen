import { nowSeconds } from './readings.js';
import type { UsageWindow, WindowReading } from './readings.js';

/**
 * BULLPEN-77: the weekly limit is paced against the time left before its reset. A run may start while
 * `used + run cost + reserve per day × days left <= PACE_TARGET`; the reserve is what is held back for Kevin.
 */
export const PACE_TARGET = 0.98;
/** Nothing starts past this, whoever asks (P0 and Kevin's override included). */
export const HARD_CEILING = 0.98;
/** Share of the week held back per day left, for P2 and P3. */
export const NORMAL_RESERVE_PER_DAY = 0.1;
/** P1 holds back half as much, so it keeps starting after P2 and P3 stop. */
export const HIGH_RESERVE_PER_DAY = 0.05;
/**
 * BULLPEN-81: Kevin's usage sprint. Nothing is held back per day from Dec 8 01:00 until Dec 11 00:00 Toronto
 * (start included, end not), so P1 to P3 start up to PACE_TARGET. Every other limit still applies.
 */
/** Sprint windows [start, end). BULLPEN-81 (Dec 8–11) and the Dec 21 limit-reset window, from 1 AM ET Dec 22 to 2 AM ET Dec 25. */
const SPRINTS: [Date, Date][] = [
  [new Date('2026-12-08T06:00:00Z'), new Date('2026-12-11T05:00:00Z')],
  [new Date('2026-12-22T06:00:00Z'), new Date('2026-12-25T07:00:00Z')],
];
/** One full five-hour window is about a tenth of the week, which converts a run's five-hour cost to weekly. */
export const WEEK_PER_FIVE_HOUR = 0.1;
/** A weekly reading with no reset time cannot be paced, so it keeps this fixed ceiling. */
export const UNPACED_CEILING = 0.8;
const HIGH_PRIORITY = 1;
const WEEKLY_WINDOWS: UsageWindow[] = ['seven_day', 'seven_day_opus'];
const SECONDS_PER_DAY = 86_400;
const SECONDS_PER_HOUR = 3_600;
const HOURS_PER_DAY = 24;
const PERCENT = 100;

export function reservePerDay(priority: number): number {
  return priority <= HIGH_PRIORITY ? HIGH_RESERVE_PER_DAY : NORMAL_RESERVE_PER_DAY;
}

export function isSprint(now: Date): boolean {
  return SPRINTS.some(([start, end]) => now >= start && now < end);
}

/** The all-models and Opus weekly windows, plus any other weekly window the API is warning about. */
export function pacedWindows(readings: WindowReading[]): WindowReading[] {
  return readings.filter(
    (reading) => reading.window !== 'five_hour' && (WEEKLY_WINDOWS.includes(reading.window) || reading.status === 'allowed_warning'),
  );
}

function daysLeft(resetsAt: number, now: Date): number {
  return Math.max(0, resetsAt - nowSeconds(now)) / SECONDS_PER_DAY;
}

/** Highest weekly utilization (run cost included) at which a run of this priority may still start. */
export function paceCeiling(reading: WindowReading, now: Date, priority: number): number {
  if (reading.resetsAt === undefined) return UNPACED_CEILING;
  if (isSprint(now)) return PACE_TARGET;
  return PACE_TARGET - reservePerDay(priority) * daysLeft(reading.resetsAt, now);
}

/** Unix seconds at which the pace line reaches this much use, or the reset when it never does. */
export function paceRetryAt(reading: WindowReading, usedAfterRun: number, priority: number): number | undefined {
  if (reading.resetsAt === undefined) return undefined;
  const room = PACE_TARGET - usedAfterRun;
  if (room <= 0) return reading.resetsAt;
  return Math.ceil(reading.resetsAt - (room / reservePerDay(priority)) * SECONDS_PER_DAY);
}

function percent(fraction: number): number {
  return Math.round(Math.max(0, fraction) * PERCENT);
}

function timeLeft(resetsAt: number, now: Date): string {
  const hours = Math.round(Math.max(0, resetsAt - nowSeconds(now)) / SECONDS_PER_HOUR);
  if (hours < 2 * HOURS_PER_DAY) return `${hours}h`;
  return `${Math.round(hours / HOURS_PER_DAY)} days`;
}

function verdict(reading: WindowReading, now: Date): string {
  const used = reading.utilization;
  if (used >= HARD_CEILING) return 'Nothing new starts.';
  if (used <= paceCeiling(reading, now, HIGH_PRIORITY + 1)) return 'All priorities can start.';
  if (used <= paceCeiling(reading, now, HIGH_PRIORITY)) return 'Only P0 and P1 can start.';
  return 'Only P0 can start.';
}

/** The weekly window with the least room under its pace line. */
function tightest(readings: WindowReading[], now: Date): WindowReading | undefined {
  const over = (reading: WindowReading): number => reading.utilization - paceCeiling(reading, now, HIGH_PRIORITY + 1);
  return [...pacedWindows(readings)].sort((a, b) => over(b) - over(a))[0];
}

/** The weekly position in one plain line, or undefined without a weekly reading. */
export function weeklyPaceLine(readings: WindowReading[], now: Date): string | undefined {
  const week = tightest(readings, now);
  if (week === undefined) return undefined;
  const resets = week.resetsAt === undefined || week.resetsAt <= nowSeconds(now) ? '' : `, resets in ${timeLeft(week.resetsAt, now)}`;
  const limit = paceCeiling(week, now, HIGH_PRIORITY + 1);
  const sprint = isSprint(now) ? ' Sprint mode is on.' : '';
  return `Week ${percent(week.utilization)}% used, ${percent(1 - week.utilization)}% left${resets}. Pace line for P2 and P3 is ${percent(limit)}%. ${verdict(week, now)}${sprint}`;
}

/** True when the pace is holding back P2 and P3 work. */
export function isWeeklyPaceTight(readings: WindowReading[], now: Date): boolean {
  const week = tightest(readings, now);
  return week !== undefined && week.utilization > paceCeiling(week, now, HIGH_PRIORITY + 1);
}
