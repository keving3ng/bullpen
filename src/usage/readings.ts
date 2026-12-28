import type { DatabaseSync } from 'node:sqlite';
import type { RateLimitStatus } from '../coordinator/stream.js';
import { readPlanSettings } from './plan-settings.js';

export type UsageWindow = 'five_hour' | 'seven_day' | 'seven_day_opus' | 'seven_day_sonnet';

export interface WindowReading {
  window: UsageWindow;
  utilization: number;
  resetsAt: number | undefined;
  status: RateLimitStatus;
  observedAt: string;
  source: 'coordinator' | 'leon' | 'probe';
  dayStart?: DayStart;
  noFiveHour?: boolean;
}

export interface DayStart {
  level: number;
  startedAt: number;
  resetsAt: number;
}

const USAGE_WINDOWS: UsageWindow[] = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'];
const RATE_LIMIT_STATUSES: RateLimitStatus[] = ['allowed', 'allowed_warning', 'rejected'];
const READING_SOURCES: WindowReading['source'][] = ['coordinator', 'leon', 'probe'];
const REJECTED_UTILIZATION = 1;
const UNKNOWN_REJECTION_RESET_S = 30 * 60;
const FIVE_HOURS_S = 5 * 60 * 60;
const SEVEN_DAYS_S = 7 * 24 * 60 * 60;
const WINDOW_LENGTH_S: Record<UsageWindow, number> = {
  five_hour: FIVE_HOURS_S,
  seven_day: SEVEN_DAYS_S,
  seven_day_opus: SEVEN_DAYS_S,
  seven_day_sonnet: SEVEN_DAYS_S,
};
const PERCENT = 100;
const MS_PER_SECOND = 1_000;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asUtilization(value: unknown): number | undefined {
  const number = asNumber(value);
  return number !== undefined && number >= 0 ? number : undefined;
}

function asWindow(value: unknown): UsageWindow | undefined {
  return USAGE_WINDOWS.find((window) => window === value);
}

function asStatus(value: unknown): RateLimitStatus | undefined {
  return RATE_LIMIT_STATUSES.find((status) => status === value);
}

function asSource(value: unknown): WindowReading['source'] {
  return READING_SOURCES.find((source) => source === value) ?? 'coordinator';
}

export function nowSeconds(now: Date): number {
  return Math.floor(now.getTime() / MS_PER_SECOND);
}

function readingFromUnifiedEntry(window: UsageWindow, entry: unknown, base: Pick<WindowReading, 'source' | 'observedAt'>): WindowReading | undefined {
  if (!isObject(entry)) return undefined;
  const status = asStatus(entry['status']) ?? 'allowed';
  const utilization = asUtilization(entry['utilization']) ?? (status === 'rejected' ? REJECTED_UTILIZATION : undefined);
  if (utilization === undefined) return undefined;
  return {
    window,
    utilization,
    resetsAt: asNumber(entry['resetsAt']),
    status,
    ...base,
  };
}

function unifiedReadings(info: JsonObject, base: Pick<WindowReading, 'source' | 'observedAt'>): Map<UsageWindow, WindowReading> {
  const readings = new Map<UsageWindow, WindowReading>();
  const windows = info['unifiedWindows'];
  if (!isObject(windows)) return readings;
  for (const window of USAGE_WINDOWS) {
    const reading = readingFromUnifiedEntry(window, windows[window], base);
    if (reading !== undefined) readings.set(window, reading);
  }
  return readings;
}

function topLevelReading(info: JsonObject, unified: WindowReading | undefined, base: Pick<WindowReading, 'source' | 'observedAt'>): WindowReading | undefined {
  const window = asWindow(info['rateLimitType']);
  const status = asStatus(info['status']);
  if (window === undefined || status === undefined) return undefined;
  const fallback = status === 'rejected' ? REJECTED_UTILIZATION : undefined;
  const utilization = asUtilization(info['utilization']) ?? unified?.utilization ?? asUtilization(info['surpassedThreshold']) ?? fallback;
  if (utilization === undefined) return undefined;
  const resetsAt = asNumber(info['resetsAt']) ?? unified?.resetsAt;
  return { window, utilization, resetsAt, status, ...base };
}

export function readingsFromRateLimitInfo(info: unknown, source: WindowReading['source'], observedAt: string): WindowReading[] {
  if (!isObject(info)) return [];
  const base = { source, observedAt };
  const readings = unifiedReadings(info, base);
  const window = asWindow(info['rateLimitType']);
  const top = topLevelReading(info, window === undefined ? undefined : readings.get(window), base);
  if (top !== undefined) readings.set(top.window, top);
  const unified = info['unifiedWindows'];
  const complete = isObject(unified) && isObject(unified['seven_day']) && window !== 'five_hour';
  return markNoFiveHour([...readings.values()], complete ? unified : undefined);
}

function markNoFiveHour(readings: WindowReading[], report: JsonObject | undefined): WindowReading[] {
  if (report === undefined || (report['five_hour'] ?? undefined) !== undefined) return readings;
  return readings.map((reading) => (reading.window === 'seven_day' ? { ...reading, noFiveHour: true } : reading));
}

function isoToSeconds(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : Math.floor(ms / MS_PER_SECOND);
}

function readingFromUsageEntry(window: UsageWindow, entry: unknown, observedAt: string): WindowReading | undefined {
  if (!isObject(entry)) return undefined;
  const percent = asUtilization(entry['utilization']);
  if (percent === undefined) return undefined;
  const status: RateLimitStatus = percent >= PERCENT ? 'rejected' : 'allowed';
  return {
    window,
    utilization: percent / PERCENT,
    resetsAt: isoToSeconds(entry['resets_at']),
    status,
    observedAt,
    source: 'probe',
  };
}

export function readingsFromUsageResponse(resp: unknown, observedAt: string): WindowReading[] | undefined {
  if (!isObject(resp)) return undefined;
  const limits = resp['rate_limits'];
  if (!isObject(limits)) return undefined;
  const readings: WindowReading[] = [];
  for (const window of USAGE_WINDOWS) {
    const reading = readingFromUsageEntry(window, limits[window], observedAt);
    if (reading !== undefined) readings.push(reading);
  }
  return markNoFiveHour(readings, limits);
}

export function recordReadings(db: DatabaseSync, readings: WindowReading[]): void {
  const upsert = db.prepare(
    `INSERT INTO usage_windows (window, utilization, resets_at, status, observed_at, source) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(window) DO UPDATE SET utilization = excluded.utilization, resets_at = excluded.resets_at,
       status = excluded.status, observed_at = excluded.observed_at, source = excluded.source`,
  );
  for (const reading of readings) {
    upsert.run(reading.window, reading.utilization, reading.resetsAt ?? null, reading.status, reading.observedAt, reading.source);
    if (reading.noFiveHour === true) recordNoFiveHour(db, reading.observedAt);
  }
}

function recordNoFiveHour(db: DatabaseSync, observedAt: string): void {
  db.prepare(
    `INSERT INTO pacer_state (id, five_hour_absent_at) VALUES (1, ?)
     ON CONFLICT(id) DO UPDATE SET five_hour_absent_at = MAX(COALESCE(five_hour_absent_at, ''), excluded.five_hour_absent_at)`,
  ).run(observedAt);
}

function isFiveHourSuperseded(db: DatabaseSync, readings: WindowReading[]): boolean {
  const mode = readPlanSettings(db).fiveHour;
  if (mode !== 'auto') return mode === 'off';
  const absentAt = db.prepare('SELECT five_hour_absent_at FROM pacer_state WHERE id = 1').get()?.['five_hour_absent_at'];
  if (typeof absentAt !== 'string') return false;
  const fiveHour = readings.find((reading) => reading.window === 'five_hour');
  return fiveHour === undefined || fiveHour.observedAt < absentAt;
}

function withoutSupersededFiveHour(db: DatabaseSync, readings: WindowReading[]): WindowReading[] {
  if (!isFiveHourSuperseded(db, readings)) return readings;
  return readings
    .filter((reading) => reading.window !== 'five_hour')
    .map((reading) => (reading.window === 'seven_day' ? { ...reading, noFiveHour: true } : reading));
}

export function readingResetAt(reading: WindowReading): number | undefined {
  if (reading.resetsAt !== undefined) return reading.resetsAt;
  return nowSeconds(new Date(reading.observedAt)) + UNKNOWN_REJECTION_RESET_S;
}

export function effectiveReading(reading: WindowReading, now: Date): WindowReading {
  if (reading.resetsAt === undefined && reading.status !== 'rejected') return unrejectedReadingWithoutReset(reading, now);
  const resetAt = readingResetAt(reading);
  if (resetAt === undefined || resetAt > nowSeconds(now)) return reading;
  return { ...reading, utilization: 0, status: 'allowed' };
}

function unrejectedReadingWithoutReset(reading: WindowReading, now: Date): WindowReading {
  const ageS = nowSeconds(now) - nowSeconds(new Date(reading.observedAt));
  if (ageS >= WINDOW_LENGTH_S[reading.window]) return { ...reading, utilization: 0, status: 'allowed' };
  if (ageS >= UNKNOWN_REJECTION_RESET_S) return { ...reading, status: 'allowed' };
  return reading;
}

function toReading(row: Record<string, unknown>): WindowReading | undefined {
  const window = asWindow(row['window']);
  const status = asStatus(row['status']);
  if (window === undefined || status === undefined) return undefined;
  const resetsAt = row['resets_at'] === null ? undefined : Number(row['resets_at']);
  return {
    window,
    utilization: Number(row['utilization']),
    resetsAt,
    status,
    observedAt: String(row['observed_at']),
    source: asSource(row['source']),
  };
}

export function storedReadings(db: DatabaseSync): WindowReading[] {
  const rows = db.prepare('SELECT window, utilization, resets_at, status, observed_at, source FROM usage_windows ORDER BY window').all();
  const readings: WindowReading[] = [];
  for (const row of rows) {
    const reading = toReading(row);
    if (reading !== undefined) readings.push(reading);
  }
  return readings;
}

export function latestReadings(db: DatabaseSync, now: Date): WindowReading[] {
  const readings = storedReadings(db).map((reading) => effectiveReading(reading, now));
  return withoutSupersededFiveHour(db, readings);
}

const STALE_AFTER_MS = 15 * 60_000;

export function isFresh(reading: WindowReading, now: Date): boolean {
  return now.getTime() - Date.parse(reading.observedAt) <= STALE_AFTER_MS;
}

const MODEL_WEEKS: UsageWindow[] = ['seven_day_opus', 'seven_day_sonnet'];

export function withoutUnreadModelWeeks(readings: WindowReading[], now: Date): WindowReading[] {
  if (!readings.some((reading) => reading.window === 'seven_day' && isFresh(reading, now))) return readings;
  return readings.filter((reading) => !MODEL_WEEKS.includes(reading.window) || reading.status === 'rejected' || isFresh(reading, now));
}

const SONNET_NEAR_LIMIT = 0.8;

export function isSonnetNearLimit(readings: WindowReading[]): boolean {
  return readings.some((reading) => reading.window === 'seven_day_sonnet' && (reading.status !== 'allowed' || reading.utilization >= SONNET_NEAR_LIMIT));
}
