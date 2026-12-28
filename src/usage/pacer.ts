import type { DatabaseSync } from 'node:sqlite';
import { bandAt } from '../scheduler/schedule.js';
import type { Band } from '../scheduler/schedule.js';
import { appendEvent } from '../store/events.js';
import type { EventKind } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { isSprintNow, liveRunLimits } from './live-limits.js';
import { readPlanSettings } from './plan-settings.js';
import { effectiveReading, isFresh, latestReadings, nowSeconds, readingResetAt, recordReadings, withoutUnreadModelWeeks } from './readings.js';
import { updateDailyPace, withDailyPace } from './daily-pace.js';
import type { WindowReading } from './readings.js';
import { HARD_CEILING, isSprint, PACE_TARGET, paceCeiling, pacedWindows, paceRetryAt, WEEK_PER_FIVE_HOUR, weeklyPaceLine } from './weekly-pace.js';

export const PACER_DENIALS = ['usage_paused', 'usage_warning', 'daytime_reserve', 'weekly_reserve', 'concurrency', 'stale_usage', 'release_waits_for_reset'] as const;
export type PacerDenial = (typeof PACER_DENIALS)[number];

export type PacerDecision =
  | { allow: true; band: Band }
  | { allow: false; band: Band; reason: PacerDenial; retryAt: number | undefined; usageRefresh?: 'failed' | 'unavailable' };

export interface PacerInput {
  now: Date;
  tz: string;
  readings: WindowReading[];
  pausedUntil: number | undefined;
  predictedCost: number;
  activeRuns: number;
  priority: number;
  recentPause: boolean;
  override?: boolean;
  fiveHourTarget?: number;
  skipWeeklyPace?: boolean;
  skipConcurrency?: boolean;
  staleSlack?: boolean;
  limits?: RunLimits;
  sprint?: boolean;
  recentRuns?: RecordedRun[];
  weekShare?: number;
}

export interface RecordedRun {
  startedAt: string;
  endedAt: string | undefined;
}

export interface UsageStatus {
  band: Band;
  windows: WindowReading[];
  pausedUntil: number | undefined;
  pauseReason: string | undefined;
  lastDecision: PacerDecision | undefined;
  weekly?: string;
  fiveHourTarget?: FiveHourTarget;
  telemetry: UsageTelemetry;
}

export interface UsageTelemetry {
  state: 'normal' | 'degraded' | 'exhausted';
  detail: string;
  lastReadingAt?: string;
}

export interface FiveHourTarget {
  target: number;
  until: number;
}

export interface PacerDeps {
  db: DatabaseSync;
  redactor: Redactor;
  tz: string;
  now: () => Date;
  probe: ((() => Promise<WindowReading[] | undefined>) & { available?: () => boolean; lastMiss?: () => string | undefined }) | undefined;
  limits?: RunLimits;
}

const FIVE_HOUR_CEILING: Record<Band, number> = { overnight: 0.9, morning: 0.7, daytime: 0.5 };
export interface RunLimits {
  daytime: number;
  sprint: number;
}
export const DEFAULT_RUN_LIMITS: RunLimits = { daytime: 3, sprint: 3 };
const P0_PRIORITY = 0;
const WEEK_USED_UP = 0.98;
const PAUSE_MARGIN_S = 120;
const DEFAULT_PAUSE_S = 30 * 60;
const PROBE_INTERVAL_MS = 5 * 60_000;
const WEEKLY_ONLY_TRUST_MS = 3 * 60 * 60_000;
const WEEKLY_ONLY_TRUST_BELOW = 0.9;
const RECENT_PAUSE_MS = 5 * 60 * 60_000;

const NO_RESET_PAUSE_S = DEFAULT_PAUSE_S;

function pauseEndS(payloadJson: string, writtenAt: string): number | undefined {
  const payload = parsePausePayload(payloadJson);
  if (payload === undefined) return undefined;
  if (typeof payload.pausedUntil === 'number') return payload.pausedUntil;
  if (typeof payload.resetsAt === 'number') return payload.resetsAt + PAUSE_MARGIN_S;
  return Math.floor(Date.parse(writtenAt) / 1000) + NO_RESET_PAUSE_S;
}

function parsePausePayload(payloadJson: string): { pausedUntil?: unknown; resetsAt?: unknown } | undefined {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    return typeof parsed === 'object' && parsed !== null ? parsed : undefined;
  } catch {
    return undefined;
  }
}
const FIVE_HOUR_MS = 5 * 60 * 60_000;
const WEEK_MS = 7 * 24 * 60 * 60_000;
const PREDICTED_COST_RUNS = 10;
const DEFAULT_PREDICTED_COST = 0.1;
const NEAR_ZERO_DELTA = 0.01;
const PACER_STATE_ID = 1;
const PACER_ACTOR = 'bullpen';
const LIMIT_HIT_REASON = 'coordinator limit_hit';
const REJECTED_REASON_SUFFIX = ' rejected';

function deny(band: Band, reason: PacerDenial, retryAt: number | undefined): PacerDecision {
  return { allow: false, band, reason, retryAt };
}

function liveRejection(readings: WindowReading[]): WindowReading | undefined {
  return readings.find((reading) => reading.status === 'rejected');
}

function pauseEnd(resetsAt: number | undefined, now: Date): number {
  return resetsAt === undefined ? nowSeconds(now) + DEFAULT_PAUSE_S : resetsAt + PAUSE_MARGIN_S;
}

function readingPauseEnd(reading: WindowReading): number {
  if (reading.resetsAt !== undefined) return reading.resetsAt + PAUSE_MARGIN_S;
  return readingResetAt(reading) ?? nowSeconds(new Date(reading.observedAt)) + DEFAULT_PAUSE_S;
}

function pauseDecision(input: PacerInput, band: Band, readings: WindowReading[]): PacerDecision | undefined {
  if (input.pausedUntil !== undefined && input.pausedUntil > nowSeconds(input.now)) return deny(band, 'usage_paused', input.pausedUntil);
  const rejected = liveRejection(readings);
  if (rejected === undefined) return undefined;
  return deny(band, 'usage_paused', readingPauseEnd(rejected));
}

function hasFreshUsage(readings: WindowReading[], now: Date, fiveHour: WindowReading | undefined): boolean {
  if (fiveHour !== undefined) return isFresh(fiveHour, now);
  if (hasNoFiveHourWindow(readings)) return readings.some((reading) => reading.window === 'seven_day' && isFresh(reading, now));
  return readings.some((reading) => isFresh(reading, now));
}

function hasNoFiveHourWindow(readings: WindowReading[]): boolean {
  return readings.some((reading) => reading.noFiveHour === true);
}

function hasUsableUsage(readings: WindowReading[], now: Date, fiveHour: WindowReading | undefined): boolean {
  if (hasFreshUsage(readings, now, fiveHour)) return true;
  if (fiveHour !== undefined || !hasNoFiveHourWindow(readings)) return false;
  return readings.some((reading) => reading.window === 'seven_day' && isTrustedWeek(reading, now));
}

function isTrustedWeek(week: WindowReading, now: Date): boolean {
  return week.utilization < WEEKLY_ONLY_TRUST_BELOW && now.getTime() - Date.parse(week.observedAt) <= WEEKLY_ONLY_TRUST_MS;
}

export const DEGRADED_RUN_LIMITS: Record<Band, number> = { overnight: 2, morning: 1, daytime: 1 };
const DISCRETIONARY_PRIORITY = 3;

function isDiscretionary(priority: number): boolean {
  return priority >= DISCRETIONARY_PRIORITY;
}

function staleDecision(input: PacerInput, band: Band, readings: WindowReading[], fiveHour: WindowReading | undefined): PacerDecision | undefined {
  if (hasUsableUsage(readings, input.now, fiveHour)) return undefined;
  const discretionary = isDiscretionary(input.priority);
  const overLimit = input.activeRuns >= DEGRADED_RUN_LIMITS[band] || (discretionary && input.activeRuns > 0);
  const afterPause = input.recentPause && (band !== 'overnight' || discretionary);
  return overLimit || afterPause ? deny(band, 'stale_usage', undefined) : undefined;
}

function weeklyRunCost(input: Pick<PacerInput, 'predictedCost' | 'weekShare'>): number {
  return input.predictedCost * (input.weekShare ?? WEEK_PER_FIVE_HOUR);
}

function estimatedReadings(input: Pick<PacerInput, 'now' | 'predictedCost' | 'recentRuns' | 'weekShare'>, readings: WindowReading[], fiveHour: WindowReading | undefined): WindowReading[] {
  const runs = input.recentRuns ?? [];
  if (runs.length === 0 || hasFreshUsage(readings, input.now, fiveHour)) return readings;
  const windowStart = new Date(input.now.getTime() - FIVE_HOUR_MS).toISOString();
  const runsSince = (iso: string) => runs.filter((run) => run.endedAt === undefined || run.endedAt > iso).length;
  const estimated = readings.map((reading) => {
    const fiveHourWindow = reading.window === 'five_hour';
    const since = latestIso([reading.observedAt, fiveHourWindow ? windowStart : undefined, passedResetIso(reading, input.now)]);
    const cost = runsSince(since) * (fiveHourWindow ? input.predictedCost : weeklyRunCost(input));
    return { ...reading, utilization: reading.utilization + cost };
  });
  if (fiveHour !== undefined || hasNoFiveHourWindow(readings)) return estimated;
  const utilization = runsSince(windowStart) * input.predictedCost;
  return [...estimated, { window: 'five_hour', utilization, resetsAt: undefined, status: 'allowed', observedAt: windowStart, source: 'coordinator' }];
}

const MS_PER_HOUR = 3_600_000;
const MS_PER_SECOND = 1_000;

function withStartsSinceReading(input: PacerInput, readings: WindowReading[]): WindowReading[] {
  const runs = input.recentRuns ?? [];
  return readings.map((reading) => {
    const since = latestIso([reading.observedAt, passedResetIso(reading, input.now)]);
    const started = runs.filter((run) => run.startedAt > since).length;
    return { ...reading, utilization: reading.utilization + started * weeklyRunCost(input) };
  });
}

function passedResetIso(reading: WindowReading, now: Date): string | undefined {
  const resetAt = reading.resetsAt;
  if (resetAt === undefined || resetAt > nowSeconds(now)) return undefined;
  return new Date(resetAt * MS_PER_SECOND).toISOString();
}

function latestIso(times: (string | undefined)[]): string {
  return times.filter((time) => time !== undefined).reduce((latest, time) => (time > latest ? time : latest), '');
}

export function currentRunCeiling(db: DatabaseSync, now: Date, configured: RunLimits = DEFAULT_RUN_LIMITS): number {
  const limits = liveRunLimits(db, configured);
  if (isSprintNow(db, now)) return limits.sprint;
  const readings = latestReadings(db, now).map((reading) => effectiveReading(reading, now));
  return deadlineRunLimit({ daytime: limits.daytime, cap: limits.sprint, predictedCost: predictedRunCost(db), weekShare: readPlanSettings(db).weekShare, now, readings });
}

export const ASSUMED_RUN_HOURS = 1;

export function deadlineRunLimit(input: { daytime: number; cap: number; predictedCost: number; weekShare?: number; now: Date; readings: WindowReading[] }): number {
  const week = input.readings.find((reading) => reading.window === 'seven_day');
  if (week === undefined || week.resetsAt === undefined) return input.daytime;
  const headroom = PACE_TARGET - week.utilization;
  const hoursLeft = (week.resetsAt * 1000 - input.now.getTime()) / MS_PER_HOUR;
  if (headroom <= 0 || hoursLeft <= 0) return input.daytime;
  const runsNeeded = headroom / weeklyRunCost({ predictedCost: costedAsDefault(input.predictedCost), weekShare: input.weekShare });
  const runsThatFit = hoursLeft / ASSUMED_RUN_HOURS;
  return Math.min(input.cap, Math.max(input.daytime, Math.ceil(runsNeeded / runsThatFit)));
}

type ConcurrencyInput = Pick<PacerInput, 'activeRuns' | 'now' | 'limits' | 'sprint' | 'predictedCost' | 'weekShare'> & { readings: WindowReading[] };

function inSprint(input: Pick<PacerInput, 'now' | 'sprint'>): boolean {
  return input.sprint ?? isSprint(input.now);
}

function concurrencyDecision(input: ConcurrencyInput, band: Band): PacerDecision | undefined {
  if (input.activeRuns < runCapFor(input)) return undefined;
  return deny(band, 'concurrency', undefined);
}

function runCapFor(input: ConcurrencyInput): number {
  const limits = input.limits ?? DEFAULT_RUN_LIMITS;
  if (inSprint(input)) return limits.sprint;
  return deadlineRunLimit({ daytime: limits.daytime, cap: limits.sprint, predictedCost: input.predictedCost, weekShare: input.weekShare, now: input.now, readings: input.readings });
}

function warningDecision(band: Band, fiveHour: WindowReading | undefined, sprint: boolean): PacerDecision | undefined {
  if (sprint) return undefined;
  return fiveHour?.status === 'allowed_warning' ? deny(band, 'usage_warning', fiveHour.resetsAt) : undefined;
}

const RELEASE_HEADROOM = 0.03;

function releaseHeadroomDecision(input: PacerInput, band: Band, fiveHour: WindowReading | undefined): PacerDecision | undefined {
  if (input.skipWeeklyPace !== true || fiveHour === undefined) return undefined;
  const hasHeadroom = 1 - fiveHour.utilization >= RELEASE_HEADROOM;
  const fitsUnderCeiling = fiveHour.utilization + input.predictedCost <= HARD_CEILING;
  if (hasHeadroom && fitsUnderCeiling) return undefined;
  return deny(band, 'release_waits_for_reset', fiveHour.resetsAt);
}

function weeklyDecision(input: PacerInput, band: Band, readings: WindowReading[]): PacerDecision | undefined {
  const cost = weeklyRunCost(input);
  const over = pacedWindows(readings, input.now).find((reading) => reading.utilization + cost > paceCeiling(reading, input.now, input.priority, inSprint(input)));
  if (over === undefined) return undefined;
  return deny(band, 'weekly_reserve', paceRetryAt(over, over.utilization + cost, input.priority, input.now, inSprint(input)) ?? over.resetsAt);
}

const STALE_PACE_SLACK = 0.05;
const STALE_PACE_IDLE_MS = 3 * MS_PER_HOUR;

function hasStalePaceSlack(input: PacerInput, readings: WindowReading[]): boolean {
  if (input.staleSlack !== true || input.activeRuns > 0) return false;
  const paced = pacedWindows(readings, input.now);
  const lastRead = latestIso(paced.map((reading) => reading.observedAt));
  if (input.now.getTime() - Date.parse(lastRead) < STALE_PACE_IDLE_MS) return false;
  if ((input.recentRuns ?? []).some((run) => run.startedAt > lastRead)) return false;
  const cost = weeklyRunCost(input);
  return paced.every((reading) => reading.utilization + cost <= paceCeiling(reading, input.now, input.priority, inSprint(input)) + STALE_PACE_SLACK);
}

function hardCeilingDecision(input: PacerInput, band: Band, readings: WindowReading[]): PacerDecision | undefined {
  const weeklyCost = weeklyRunCost(input);
  const week = pacedWindows(readings, input.now).find((reading) => reading.utilization + weeklyCost > HARD_CEILING);
  if (week !== undefined) return deny(band, 'weekly_reserve', week.resetsAt);
  const fiveHour = readings.find((reading) => reading.window === 'five_hour');
  if (fiveHour === undefined || fiveHour.utilization + input.predictedCost <= HARD_CEILING) return undefined;
  return deny(band, 'daytime_reserve', fiveHour.resetsAt);
}

function fiveHourDecision(input: PacerInput, band: Band, fiveHour: WindowReading | undefined): PacerDecision | undefined {
  const utilization = fiveHour?.utilization ?? 0;
  const ceiling = inSprint(input) ? HARD_CEILING : Math.max(FIVE_HOUR_CEILING[band], input.fiveHourTarget ?? 0);
  if (utilization + input.predictedCost <= ceiling) return undefined;
  return deny(band, 'daytime_reserve', fiveHour?.resetsAt);
}

export function decideOffSubscription(input: { now: Date; tz: string; activeRuns: number; priority: number; limits?: RunLimits; sprint?: boolean }): PacerDecision {
  const band = bandAt(input.now, input.tz);
  return concurrencyDecision({ activeRuns: input.activeRuns, now: input.now, predictedCost: 0, readings: [], limits: input.limits, sprint: input.sprint }, band) ?? { allow: true, band };
}

export function decide(input: PacerInput): PacerDecision {
  const band = bandAt(input.now, input.tz);
  const readings = input.readings.map((reading) => effectiveReading(reading, input.now));
  const paused = pauseDecision(input, band, readings);
  if (paused !== undefined) return paused;
  const read = readings.find((reading) => reading.window === 'five_hour');
  const stale = staleDecision(input, band, readings, read);
  if (stale !== undefined) return stale;
  const estimated = estimatedReadings(input, readings, read);
  const fiveHour = estimated.find((reading) => reading.window === 'five_hour');
  const releaseWaits = releaseHeadroomDecision(input, band, fiveHour);
  if (releaseWaits !== undefined) return releaseWaits;
  const blocked = hardCeilingDecision(input, band, estimated);
  if (blocked !== undefined) return blocked;
  const concurrency = input.skipConcurrency === true ? undefined : concurrencyDecision({ ...input, readings: estimated }, band);
  if (concurrency !== undefined) return concurrency;
  if (input.priority === P0_PRIORITY) return { allow: true, band };
  if (input.override === true) return { allow: true, band };
  const unpaced = input.skipWeeklyPace === true || hasStalePaceSlack(input, readings);
  const charged = hasFreshUsage(readings, input.now, read) ? withStartsSinceReading(input, readings) : estimated;
  const weekly = unpaced ? undefined : weeklyDecision(input, band, charged);
  const fiveHourRefusal = hasNoFiveHourWindow(readings) ? undefined : fiveHourDecision(input, band, fiveHour);
  const refusal = warningDecision(band, fiveHour, inSprint(input)) ?? weekly ?? fiveHourRefusal;
  return refusal ?? { allow: true, band };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? DEFAULT_PREDICTED_COST;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

export function predictedRunCost(db: DatabaseSync): number {
  const rows = db.prepare('SELECT usage_delta FROM runs WHERE usage_delta IS NOT NULL ORDER BY started_at DESC LIMIT ?').all(PREDICTED_COST_RUNS);
  if (rows.length === 0) return DEFAULT_PREDICTED_COST;
  return median(rows.map((row) => costedAsDefault(Number(row['usage_delta']))));
}

function costedAsDefault(delta: number): number {
  return delta >= NEAR_ZERO_DELTA ? delta : DEFAULT_PREDICTED_COST;
}

interface PauseState {
  pausedUntil: number | undefined;
  reason: string | undefined;
}

export class Pacer {
  private lastDecision: PacerDecision | undefined;
  private lastProbeAtMs: number | undefined;
  private refresh: Promise<void> | undefined;

  constructor(private readonly deps: PacerDeps) {}

  async admit(input: { priority: number; activeRuns: number; override?: boolean; skipWeeklyPace?: boolean; skipConcurrency?: boolean; staleSlack?: boolean; skipUsageProbe?: boolean }): Promise<PacerDecision> {
    this.resumeIfExpired();
    if (input.skipUsageProbe !== true) await this.probeIfStale();
    const now = this.deps.now();
    const readings = withDailyPace(this.deps.db, latestReadings(this.deps.db, now), now, this.deps.tz);
    const decision = decide({
      now,
      tz: this.deps.tz,
      readings,
      recentRuns: this.recentRuns(now),
      pausedUntil: this.pauseState().pausedUntil,
      predictedCost: predictedRunCost(this.deps.db),
      activeRuns: input.activeRuns,
      priority: input.priority,
      recentPause: this.hadRecentPause(now),
      override: input.override === true,
      skipWeeklyPace: input.skipWeeklyPace === true,
      skipConcurrency: input.skipConcurrency === true,
      staleSlack: input.staleSlack === true,
      limits: liveRunLimits(this.deps.db, this.deps.limits ?? DEFAULT_RUN_LIMITS),
      sprint: isSprintNow(this.deps.db, now),
      weekShare: readPlanSettings(this.deps.db).weekShare,
      ...this.targetInput(now),
    });
    this.lastDecision = this.withRefreshFailure(decision);
    return this.lastDecision;
  }

  private withRefreshFailure(decision: PacerDecision): PacerDecision {
    if (decision.allow || decision.reason !== 'stale_usage' || this.deps.probe === undefined || this.lastProbeAtMs === undefined) return decision;
    if (this.deps.probe.available?.() === false) return { ...decision, usageRefresh: 'unavailable' };
    return { ...decision, retryAt: Math.ceil((this.lastProbeAtMs + PROBE_INTERVAL_MS) / 1000), usageRefresh: 'failed' };
  }

  observe(readings: WindowReading[]): void {
    if (readings.length === 0) return;
    updateDailyPace(this.deps.db, readings, this.deps.tz);
    recordReadings(this.deps.db, readings);
    for (const reading of readings) {
      if (reading.status !== 'rejected') {
        this.clearPauseIfLifted(reading);
        continue;
      }
      this.extendPause(readingPauseEnd(reading), `${reading.window}${REJECTED_REASON_SUFFIX}`);
    }
  }

  private clearPauseIfLifted(reading: WindowReading): void {
    const pause = this.pauseState();
    const gone = reading.noFiveHour === true && pause.reason === 'five_hour rejected';
    if (pause.pausedUntil === undefined || (!gone && pause.reason !== `${reading.window} rejected`)) return;
    const others = latestReadings(this.deps.db, this.deps.now()).filter((other) => other.window !== reading.window);
    if (others.some((other) => other.status === 'rejected')) return;
    if (!this.readingPostdatesPause(reading)) return;
    this.writePause(undefined, undefined);
    this.event('usage_resume', { pausedUntil: pause.pausedUntil, reason: pause.reason, lifted: reading.window });
  }

  private readingPostdatesPause(reading: WindowReading): boolean {
    const row = this.deps.db.prepare("SELECT json_extract(payload, '$.setAt') AS set_at FROM events WHERE actor = ? AND kind = 'usage_pause' ORDER BY id DESC LIMIT 1").get(PACER_ACTOR);
    const setAt = row?.['set_at'];
    if (typeof setAt !== 'string') return true;
    return Date.parse(reading.observedAt) >= Date.parse(setAt);
  }

  limitRejected(): boolean {
    const { pausedUntil, reason } = this.pauseState();
    if (pausedUntil === undefined || pausedUntil <= nowSeconds(this.deps.now())) return false;
    return reason === LIMIT_HIT_REASON || reason?.endsWith(REJECTED_REASON_SUFFIX) === true;
  }

  limitReached(): boolean {
    if (this.limitRejected()) return true;
    const week = latestReadings(this.deps.db, this.deps.now()).find((reading) => reading.window === 'seven_day');
    return week !== undefined && week.utilization >= WEEK_USED_UP;
  }

  onLimitHit(resetsAt: number | undefined): void {
    const now = this.deps.now();
    const upcoming = resetsAt !== undefined && resetsAt > nowSeconds(now) ? resetsAt : this.nextFiveHourReset(now);
    this.extendPause(pauseEnd(upcoming, now), LIMIT_HIT_REASON);
  }

  private nextFiveHourReset(now: Date): number | undefined {
    const resetsAt = latestReadings(this.deps.db, now).find((reading) => reading.window === 'five_hour')?.resetsAt;
    return resetsAt !== undefined && resetsAt > nowSeconds(now) ? resetsAt : undefined;
  }

  status(): UsageStatus {
    const now = this.deps.now();
    const pause = this.pauseState();
    const windows = withDailyPace(this.deps.db, latestReadings(this.deps.db, now), now, this.deps.tz);
    const weekly = weeklyPaceLine(windows, now, isSprintNow(this.deps.db, now));
    return {
      ...(weekly === undefined ? {} : { weekly }),
      telemetry: this.telemetry(windows, pause, now),
      band: bandAt(now, this.deps.tz),
      windows,
      pausedUntil: pause.pausedUntil,
      pauseReason: pause.reason,
      lastDecision: this.lastDecision,
      ...(this.activeTarget(now) === undefined ? {} : { fiveHourTarget: this.activeTarget(now) }),
    };
  }

  setFiveHourTarget(target: number, untilSec: number): void {
    this.deps.db.prepare('INSERT INTO pacer_state (id, five_hour_target, five_hour_target_until) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET five_hour_target = excluded.five_hour_target, five_hour_target_until = excluded.five_hour_target_until').run(PACER_STATE_ID, target, untilSec);
    this.event('usage', { stage: 'five_hour_target_set', target, until: untilSec });
  }

  clearFiveHourTarget(): void {
    this.deps.db.prepare('UPDATE pacer_state SET five_hour_target = NULL, five_hour_target_until = NULL WHERE id = ?').run(PACER_STATE_ID);
    this.event('usage', { stage: 'five_hour_target_cleared' });
  }

  private activeTarget(now: Date): FiveHourTarget | undefined {
    const row = this.deps.db.prepare('SELECT five_hour_target, five_hour_target_until FROM pacer_state WHERE id = ?').get(PACER_STATE_ID);
    if (row === undefined || row['five_hour_target'] === null || row['five_hour_target_until'] === null) return undefined;
    const until = Number(row['five_hour_target_until']);
    return until > nowSeconds(now) ? { target: Number(row['five_hour_target']), until } : undefined;
  }

  private targetInput(now: Date): { fiveHourTarget?: number } {
    const active = this.activeTarget(now);
    return active === undefined ? {} : { fiveHourTarget: active.target };
  }

  private recentRuns(now: Date): RecordedRun[] {
    const since = new Date(now.getTime() - WEEK_MS).toISOString();
    const rows = this.deps.db.prepare('SELECT started_at, ended_at FROM runs WHERE started_at > ?').all(since);
    return rows.map((row) => ({ startedAt: String(row['started_at']), endedAt: row['ended_at'] === null ? undefined : String(row['ended_at']) }));
  }

  private telemetry(readings: WindowReading[], pause: PauseState, now: Date): UsageTelemetry {
    const newest = readings.map((reading) => reading.observedAt).sort().at(-1);
    const at = newest === undefined ? {} : { lastReadingAt: newest };
    const predictedCost = predictedRunCost(this.deps.db);
    const { weekShare } = readPlanSettings(this.deps.db);
    const estimated = estimatedReadings({ now, predictedCost, weekShare, recentRuns: this.recentRuns(now) }, readings, readings.find((reading) => reading.window === 'five_hour'));
    const nextRun = (reading: WindowReading) => reading.utilization + (reading.window === 'five_hour' ? predictedCost : weeklyRunCost({ predictedCost, weekShare }));
    const atCeiling = withoutUnreadModelWeeks(estimated, now).find((reading) => reading.status === 'rejected' || nextRun(reading) > HARD_CEILING);
    if ((pause.pausedUntil !== undefined && pause.pausedUntil > nowSeconds(now)) || atCeiling !== undefined) {
      const why = atCeiling === undefined ? (pause.reason ?? 'usage pause') : `${atCeiling.window} at ${Math.round(atCeiling.utilization * 100)}%`;
      return { state: 'exhausted', detail: `Usage limit reached (${why}): new subscription runs wait for the reset.`, ...at };
    }
    const fiveHour = readings.find((reading) => reading.window === 'five_hour');
    if (hasFreshUsage(readings, now, fiveHour)) return { state: 'normal', detail: 'Usage readings are fresh.', ...at };
    const miss = this.deps.probe?.lastMiss?.();
    const cause = miss === undefined ? '' : ` Probe: ${miss}.`;
    if (hasUsableUsage(readings, now, fiveHour)) return { state: 'normal', detail: `Pacing on the last weekly reading plus recorded runs.${cause}`, ...at };
    return { state: 'degraded', detail: `No fresh usage reading: pacing on recorded runs, fewer runs at once, important work first.${cause}`, ...at };
  }

  private pauseState(): PauseState {
    const row = this.deps.db.prepare('SELECT paused_until, reason FROM pacer_state WHERE id = ?').get(PACER_STATE_ID);
    if (row === undefined || row['paused_until'] === null) return { pausedUntil: undefined, reason: undefined };
    return { pausedUntil: Number(row['paused_until']), reason: row['reason'] === null ? undefined : String(row['reason']) };
  }

  private writePause(pausedUntil: number | undefined, reason: string | undefined): void {
    this.deps.db
      .prepare(
        'INSERT INTO pacer_state (id, paused_until, reason) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET paused_until = excluded.paused_until, reason = excluded.reason',
      )
      .run(PACER_STATE_ID, pausedUntil ?? null, reason ?? null);
  }

  private extendPause(until: number, reason: string): void {
    const current = this.pauseState().pausedUntil;
    if (current !== undefined && current >= until) return;
    this.writePause(until, reason);
    this.event('usage_pause', { pausedUntil: until, reason, setAt: this.deps.now().toISOString() });
  }

  private resumeIfExpired(): void {
    const pause = this.pauseState();
    if (pause.pausedUntil === undefined || pause.pausedUntil > nowSeconds(this.deps.now())) return;
    this.writePause(undefined, undefined);
    this.event('usage_resume', { pausedUntil: pause.pausedUntil, reason: pause.reason ?? null });
  }

  private async probeIfStale(): Promise<void> {
    if (this.refresh !== undefined) return this.refresh;
    const probe = this.deps.probe;
    if (probe === undefined) return;
    const now = this.deps.now();
    const latest = latestReadings(this.deps.db, now);
    if (hasFreshUsage(latest, now, latest.find((reading) => reading.window === 'five_hour'))) return;
    if (this.lastProbeAtMs !== undefined && now.getTime() - this.lastProbeAtMs < PROBE_INTERVAL_MS) return;
    this.lastProbeAtMs = now.getTime();
    this.refresh = (async () => {
      const readings = await this.runProbe(probe);
      if (readings !== undefined) this.observe(readings);
    })().finally(() => {
      this.refresh = undefined;
    });
    return this.refresh;
  }

  private async runProbe(probe: () => Promise<WindowReading[] | undefined>): Promise<WindowReading[] | undefined> {
    try {
      return await probe();
    } catch (error) {
      this.event('error', { stage: 'usage_probe', message: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  private hadRecentPause(now: Date): boolean {
    const since = new Date(now.getTime() - RECENT_PAUSE_MS).toISOString();
    const rows = this.deps.db.prepare("SELECT ts, payload FROM events WHERE kind = 'usage_pause' AND ts >= ? AND id > ?").all(since, this.lastResumeId());
    const nowS = nowSeconds(now);
    return rows.some((row) => (pauseEndS(String(row['payload']), String(row['ts'])) ?? Number.POSITIVE_INFINITY) > nowS);
  }

  private lastResumeId(): number {
    const row = this.deps.db.prepare("SELECT MAX(id) AS id FROM events WHERE kind = 'usage_resume'").get();
    return Number(row?.['id'] ?? 0);
  }

  private event(kind: EventKind, payload: Record<string, unknown>): void {
    appendEvent(this.deps.db, this.deps.redactor, { actor: PACER_ACTOR, kind, payload });
  }
}
