import type { DatabaseSync } from 'node:sqlite';
import type { RateLimitStatus } from '../coordinator/stream.js';

/** The subscription windows the pacer tracks (others, such as overage, are ignored). */
export type UsageWindow = 'five_hour' | 'seven_day' | 'seven_day_opus' | 'seven_day_sonnet';

/**
 * One window's usage at a moment. `utilization` is always a 0–1 fraction; `resetsAt` is Unix
 * epoch seconds (the SDK's unit).
 */
export interface WindowReading {
  window: UsageWindow;
  utilization: number;
  resetsAt: number | undefined;
  status: RateLimitStatus;
  observedAt: string;
  source: 'coordinator' | 'leon' | 'probe';
  /** BULLPEN-432: the day's starting level and time for this weekly reading (set by withDailyPace in src/usage/daily-pace.ts). */
  dayStart?: DayStart;
}

/** BULLPEN-432: the weekly level at the start of a day, and when that day's pace began. */
export interface DayStart {
  level: number;
  startedAt: number;
  resetsAt: number;
}

const USAGE_WINDOWS: UsageWindow[] = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'];
const RATE_LIMIT_STATUSES: RateLimitStatus[] = ['allowed', 'allowed_warning', 'rejected'];
const READING_SOURCES: WindowReading['source'][] = ['coordinator', 'leon', 'probe'];
/** A rejected window reported without a utilization is treated as fully used. */
const REJECTED_UTILIZATION = 1;
/** Limit handling: a rejected window with no reset time is assumed to reset 30 min after it was observed. */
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

/** One `unifiedWindows` entry (fractions); undefined when it carries no usable utilization. */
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

/**
 * The top-level status, resetsAt and utilization describe only the `rateLimitType` window. A rejected
 * window with no utilization anywhere still yields a reading (at 1.0) so the pause is not lost.
 */
function topLevelReading(info: JsonObject, unified: WindowReading | undefined, base: Pick<WindowReading, 'source' | 'observedAt'>): WindowReading | undefined {
  const window = asWindow(info['rateLimitType']);
  const status = asStatus(info['status']);
  if (window === undefined || status === undefined) return undefined;
  const fallback = status === 'rejected' ? REJECTED_UTILIZATION : undefined;
  // surpassedThreshold (the warning threshold crossed) is a lower bound when no utilization is sent.
  const utilization = asUtilization(info['utilization']) ?? unified?.utilization ?? asUtilization(info['surpassedThreshold']) ?? fallback;
  if (utilization === undefined) return undefined;
  const resetsAt = asNumber(info['resetsAt']) ?? unified?.resetsAt;
  return { window, utilization, resetsAt, status, ...base };
}

/** Readings from an SDK `rate_limit_info` (fractions), read defensively; unknown shapes yield []. */
export function readingsFromRateLimitInfo(info: unknown, source: WindowReading['source'], observedAt: string): WindowReading[] {
  if (!isObject(info)) return [];
  const base = { source, observedAt };
  const readings = unifiedReadings(info, base);
  const window = asWindow(info['rateLimitType']);
  const top = topLevelReading(info, window === undefined ? undefined : readings.get(window), base);
  if (top !== undefined) readings.set(top.window, top);
  return [...readings.values()];
}

function isoToSeconds(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : Math.floor(ms / MS_PER_SECOND);
}

/** One usage-response window (percent, ISO reset time). At or above 100% it is reported as rejected. */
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

/** Readings from the SDK usage response (percent); undefined when `rate_limits` is null or missing. */
export function readingsFromUsageResponse(resp: unknown, observedAt: string): WindowReading[] | undefined {
  if (!isObject(resp)) return undefined;
  const limits = resp['rate_limits'];
  if (!isObject(limits)) return undefined;
  const readings: WindowReading[] = [];
  for (const window of USAGE_WINDOWS) {
    const reading = readingFromUsageEntry(window, limits[window], observedAt);
    if (reading !== undefined) readings.push(reading);
  }
  return readings;
}

/** Stores each reading as its window's latest. */
export function recordReadings(db: DatabaseSync, readings: WindowReading[]): void {
  const upsert = db.prepare(
    `INSERT INTO usage_windows (window, utilization, resets_at, status, observed_at, source) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(window) DO UPDATE SET utilization = excluded.utilization, resets_at = excluded.resets_at,
       status = excluded.status, observed_at = excluded.observed_at, source = excluded.source`,
  );
  for (const reading of readings) {
    upsert.run(reading.window, reading.utilization, reading.resetsAt ?? null, reading.status, reading.observedAt, reading.source);
  }
}

/**
 * When the window is known (or assumed) to reset: its `resetsAt`, else 30 min after the reading was
 * observed, so a rejection without a reset time never blocks dispatch forever.
 */
export function readingResetAt(reading: WindowReading): number | undefined {
  if (reading.resetsAt !== undefined) return reading.resetsAt;
  return nowSeconds(new Date(reading.observedAt)) + UNKNOWN_REJECTION_RESET_S;
}

/** A window whose reset time has passed is back to 0 and allowed. */
export function effectiveReading(reading: WindowReading, now: Date): WindowReading {
  if (reading.resetsAt === undefined && reading.status !== 'rejected') return unrejectedReadingWithoutReset(reading, now);
  const resetAt = readingResetAt(reading);
  if (resetAt === undefined || resetAt > nowSeconds(now)) return reading;
  return { ...reading, utilization: 0, status: 'allowed' };
}

/**
 * BULLPEN-394: a reading with no reset time keeps its utilization until a newer reading replaces it or a whole window
 * has passed since it was observed; only its warning status lapses after 30 min.
 */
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

/** The latest reading per window, with windows that have reset counted as 0 and allowed. */
export function latestReadings(db: DatabaseSync, now: Date): WindowReading[] {
  const rows = db.prepare('SELECT window, utilization, resets_at, status, observed_at, source FROM usage_windows ORDER BY window').all();
  const readings: WindowReading[] = [];
  for (const row of rows) {
    const reading = toReading(row);
    if (reading !== undefined) readings.push(effectiveReading(reading, now));
  }
  return readings;
}

const SONNET_NEAR_LIMIT = 0.8;

export function isSonnetNearLimit(readings: WindowReading[]): boolean {
  return readings.some((reading) => reading.window === 'seven_day_sonnet' && (reading.status !== 'allowed' || reading.utilization >= SONNET_NEAR_LIMIT));
}
