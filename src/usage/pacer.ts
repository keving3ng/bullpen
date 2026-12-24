import type { DatabaseSync } from 'node:sqlite';
import { bandAt } from '../scheduler/schedule.js';
import type { Band } from '../scheduler/schedule.js';
import { appendEvent } from '../store/events.js';
import type { EventKind } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { isSprintNow, liveRunLimits } from './live-limits.js';
import { effectiveReading, latestReadings, nowSeconds, readingResetAt, recordReadings } from './readings.js';
import { updateDailyPace, withDailyPace } from './daily-pace.js';
import type { WindowReading } from './readings.js';
import { HARD_CEILING, isSprint, PACE_TARGET, paceCeiling, pacedWindows, paceRetryAt, WEEK_PER_FIVE_HOUR, weeklyPaceLine } from './weekly-pace.js';

export type PacerDenial = 'usage_paused' | 'usage_warning' | 'daytime_reserve' | 'weekly_reserve' | 'concurrency' | 'stale_usage' | 'release_waits_for_reset';

/**
 * `retryAt` is Unix epoch seconds, when known. `usageRefresh: 'failed'` marks a `stale_usage` refusal made after the
 * pacer tried to fetch a fresh reading and could not (BULLPEN-157); its `retryAt` is when the next refresh may run.
 * `'unavailable'`: the probe has turned itself off until restart, so no refresh is coming and there is no `retryAt`.
 */
export type PacerDecision =
  | { allow: true; band: Band }
  | { allow: false; band: Band; reason: PacerDenial; retryAt: number | undefined; usageRefresh?: 'failed' | 'unavailable' };

/**
 * Everything `decide` looks at. `override` is set only for a ticket Kevin named in his own Telegram turn
 * (src/usage/override.ts); otherwise who asked does not change the decision. `pausedUntil` is Unix epoch seconds.
 */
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
  /** BULLPEN-146: Kevin's active five-hour target; raises the five-hour ceiling for every band, never past the hard ceiling. */
  fiveHourTarget?: number;
  /** BULLPEN-166: skips the weekly pace only (the release job); pause, stale usage, the hard ceilings and the five-hour limits still apply. */
  skipWeeklyPace?: boolean;
  /** BULLPEN-168: skips the daytime one-coordinator limit only (the release job); the rest of the checks still apply. */
  skipConcurrency?: boolean;
  /** BULLPEN-298: the run ceilings; absent: DEFAULT_RUN_LIMITS. */
  limits?: RunLimits;
  sprint?: boolean;
  /** BULLPEN-259: the runs of the last 7 days (ISO times; no end while running); charged against stale readings only. */
  recentRuns?: RecordedRun[];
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
  /** The weekly pace in plain words. */
  weekly?: string;
  /** BULLPEN-146: Kevin's active five-hour target (0-1) and when it ends (Unix seconds); absent when none or ended. */
  fiveHourTarget?: FiveHourTarget;
  /** BULLPEN-259: whether usage readings are healthy, missing or stale, or a limit is reached. */
  telemetry: UsageTelemetry;
}

/**
 * BULLPEN-259: `normal`: a fresh reading paces runs. `degraded`: no fresh reading, so the pacer uses the recorded-run
 * estimate, fewer runs at once and important work first. `exhausted`: a pause, a rejected window or an (estimated)
 * window at the hard ceiling stops new subscription runs. `detail` is one plain sentence (with the probe's reason).
 */
export interface UsageTelemetry {
  state: 'normal' | 'degraded' | 'exhausted';
  detail: string;
  /** Newest reading's time (ISO), absent when there is none. */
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
  /** Active usage read (Task B4a); undefined keeps the pacer passive. `available() === false`: off until restart. */
  probe: ((() => Promise<WindowReading[] | undefined>) & { available?: () => boolean; lastMiss?: () => string | undefined }) | undefined;
  /** BULLPEN-298: the run ceilings from config; absent: DEFAULT_RUN_LIMITS. */
  limits?: RunLimits;
}

/** Five-hour ceiling per band: utilization + predicted run cost must stay at or below it. */
const FIVE_HOUR_CEILING: Record<Band, number> = { overnight: 0.9, morning: 0.7, daytime: 0.5 };
/** BULLPEN-298: whole-process run ceilings by band. */
export interface RunLimits {
  daytime: number;
  sprint: number;
}
export const DEFAULT_RUN_LIMITS: RunLimits = { daytime: 3, sprint: 3 }; // the config defaults (src/config.ts)
/** Workbench P0 skips ceilings and warnings, but never a pause, the stale-usage rule, the overall run ceiling or the hard ceiling. */
const P0_PRIORITY = 0;
/** A rejected window pauses until its reset plus this margin. */
const PAUSE_MARGIN_S = 120;
/** A rejected window with no reset time pauses this long. */
const DEFAULT_PAUSE_S = 30 * 60;
const STALE_AFTER_MS = 15 * 60_000;
const PROBE_INTERVAL_MS = 5 * 60_000;
const RECENT_PAUSE_MS = 5 * 60 * 60_000;

/** A pause written without a reset time ends this long after it was written, as the pacer's own default. */
const NO_RESET_PAUSE_S = DEFAULT_PAUSE_S;

/**
 * When a recorded usage pause ends (epoch seconds): its pausedUntil, else its reset plus the margin, else 30 min after it
 * was written. Undefined when the payload is unreadable, so the pause stays recent for the whole lookback.
 */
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
/** BULLPEN-259: with no five-hour reading, the recorded-run estimate counts the runs of one five-hour window. */
const FIVE_HOUR_MS = 5 * 60 * 60_000;
const WEEK_MS = 7 * 24 * 60 * 60_000;
const PREDICTED_COST_RUNS = 10;
const DEFAULT_PREDICTED_COST = 0.1;
/** BULLPEN-313 / BULLPEN-355: a recorded delta below this is as good as zero (a measurement gap), so it is costed as a default run. */
const NEAR_ZERO_DELTA = 0.01;
const PACER_STATE_ID = 1;
const PACER_ACTOR = 'bullpen';
const LIMIT_HIT_REASON = 'coordinator limit_hit';

function deny(band: Band, reason: PacerDenial, retryAt: number | undefined): PacerDecision {
  return { allow: false, band, reason, retryAt };
}

/** Rejected readings whose window has not reset yet. */
function liveRejection(readings: WindowReading[]): WindowReading | undefined {
  return readings.find((reading) => reading.status === 'rejected');
}

/** A limit hit pauses until resetsAt + 120 s, or 30 min from now without one. */
function pauseEnd(resetsAt: number | undefined, now: Date): number {
  return resetsAt === undefined ? nowSeconds(now) + DEFAULT_PAUSE_S : resetsAt + PAUSE_MARGIN_S;
}

/** A rejected reading pauses until resetsAt + 120 s, or 30 min after it was observed (a fixed end, not a moving one). */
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

function isFresh(reading: WindowReading, now: Date): boolean {
  return now.getTime() - Date.parse(reading.observedAt) <= STALE_AFTER_MS;
}

/**
 * Usage is fresh when the five-hour reading is within 15 min. On a weekly-only plan there is no five-hour window, so any
 * fresh reading counts: a probe refreshes every window at once.
 */
function hasFreshUsage(readings: WindowReading[], now: Date, fiveHour: WindowReading | undefined): boolean {
  if (fiveHour !== undefined) return isFresh(fiveHour, now);
  return readings.some((reading) => isFresh(reading, now));
}

/**
 * BULLPEN-259: with usage unknown (no fresh reading within 15 min), concurrency drops to these totals, P0 included:
 * one run in daytime and morning, two overnight. A sprint does not raise them.
 */
export const DEGRADED_RUN_LIMITS: Record<Band, number> = { overnight: 2, morning: 1, daytime: 1 };
/** BULLPEN-259: P3 and below (docs tickets are paced as P3) is discretionary: with usage unknown it runs only alone. */
const DISCRETIONARY_PRIORITY = 3;

function isDiscretionary(priority: number): boolean {
  return priority >= DISCRETIONARY_PRIORITY;
}

/**
 * Unknown usage (BULLPEN-259, degraded): concurrency drops to DEGRADED_RUN_LIMITS; after a usage pause in the last 5 h
 * only overnight important work (P0–P2) starts; discretionary work (P3+) starts only on an idle, unpaused Bullpen.
 * The ceilings then apply to the recorded-call estimate (`estimatedReadings`).
 */
function staleDecision(input: PacerInput, band: Band, readings: WindowReading[], fiveHour: WindowReading | undefined): PacerDecision | undefined {
  if (hasFreshUsage(readings, input.now, fiveHour)) return undefined;
  const discretionary = isDiscretionary(input.priority);
  const overLimit = input.activeRuns >= DEGRADED_RUN_LIMITS[band] || (discretionary && input.activeRuns > 0);
  const afterPause = input.recentPause && (band !== 'overnight' || discretionary);
  return overLimit || afterPause ? deny(band, 'stale_usage', undefined) : undefined;
}

/**
 * BULLPEN-259: with usage unknown, every window counts each run still running after its own reading (started since,
 * or in flight when it was taken) at the full predicted cost (the five-hour window at most its last five hours; with no
 * five-hour reading, every run of the last five hours): a conservative estimate from recorded calls. Fresh usage is used as read.
 */
function estimatedReadings(input: Pick<PacerInput, 'now' | 'predictedCost' | 'recentRuns'>, readings: WindowReading[], fiveHour: WindowReading | undefined): WindowReading[] {
  const runs = input.recentRuns ?? [];
  if (runs.length === 0 || hasFreshUsage(readings, input.now, fiveHour)) return readings;
  const windowStart = new Date(input.now.getTime() - FIVE_HOUR_MS).toISOString();
  const runsSince = (iso: string) => runs.filter((run) => run.endedAt === undefined || run.endedAt > iso).length;
  const estimated = readings.map((reading) => {
    const fiveHourWindow = reading.window === 'five_hour';
    const since = latestIso([reading.observedAt, fiveHourWindow ? windowStart : undefined, passedResetIso(reading, input.now)]);
    const cost = runsSince(since) * input.predictedCost * (fiveHourWindow ? 1 : WEEK_PER_FIVE_HOUR);
    return { ...reading, utilization: reading.utilization + cost };
  });
  if (fiveHour !== undefined) return estimated;
  const utilization = runsSince(windowStart) * input.predictedCost;
  // Dated at the window start, so the estimate is never taken for a fresh reading.
  return [...estimated, { window: 'five_hour', utilization, resetsAt: undefined, status: 'allowed', observedAt: windowStart, source: 'coordinator' }];
}

const MS_PER_HOUR = 3_600_000;
const MS_PER_SECOND = 1_000;

/** BULLPEN-PACE-1: the window's reset time (ISO) when it has passed, so runs before it are not charged to the new window. */
function passedResetIso(reading: WindowReading, now: Date): string | undefined {
  const resetAt = reading.resetsAt;
  if (resetAt === undefined || resetAt > nowSeconds(now)) return undefined;
  return new Date(resetAt * MS_PER_SECOND).toISOString();
}

function latestIso(times: (string | undefined)[]): string {
  return times.filter((time) => time !== undefined).reduce((latest, time) => (time > latest ? time : latest), '');
}

/** BULLPEN-305: the run ceiling in force now, from the stored readings: the sprint maximum in a sprint, else the deadline rule. */
export function currentRunCeiling(db: DatabaseSync, now: Date, configured: RunLimits = DEFAULT_RUN_LIMITS): number {
  const limits = liveRunLimits(db, configured);
  if (isSprintNow(db, now)) return limits.sprint;
  const readings = latestReadings(db, now).map((reading) => effectiveReading(reading, now));
  return deadlineRunLimit({ daytime: limits.daytime, cap: limits.sprint, predictedCost: predictedRunCost(db), now, readings });
}

/** BULLPEN-305: assumed wall-clock length of one run, used to count the runs that fit before the weekly reset. */
export const ASSUMED_RUN_HOURS = 1;

/**
 * BULLPEN-305: the concurrency ceiling outside a sprint. It is the daytime limit unless the weekly reset is near and
 * usage is left below the pace target. Then it is the runs needed to spend that headroom (each run costs
 * predictedCost × WEEK_PER_FIVE_HOUR of the week) divided by the runs that fit before the reset, rounded up, clamped
 * to [daytime, cap]. Plenty of time, or little headroom, keeps the daytime limit.
 */
export function deadlineRunLimit(input: { daytime: number; cap: number; predictedCost: number; now: Date; readings: WindowReading[] }): number {
  const week = input.readings.find((reading) => reading.window === 'seven_day');
  if (week === undefined || week.resetsAt === undefined) return input.daytime;
  const headroom = PACE_TARGET - week.utilization;
  const hoursLeft = (week.resetsAt * 1000 - input.now.getTime()) / MS_PER_HOUR;
  if (headroom <= 0 || hoursLeft <= 0) return input.daytime;
  const runsNeeded = headroom / (costedAsDefault(input.predictedCost) * WEEK_PER_FIVE_HOUR);
  const runsThatFit = hoursLeft / ASSUMED_RUN_HOURS;
  return Math.min(input.cap, Math.max(input.daytime, Math.ceil(runsNeeded / runsThatFit)));
}

type ConcurrencyInput = Pick<PacerInput, 'activeRuns' | 'now' | 'limits' | 'sprint' | 'predictedCost'> & { readings: WindowReading[] };

function inSprint(input: Pick<PacerInput, 'now' | 'sprint'>): boolean {
  return input.sprint ?? isSprint(input.now);
}

function concurrencyDecision(input: ConcurrencyInput, band: Band): PacerDecision | undefined {
  if (input.activeRuns < runCapFor(input)) return undefined;
  return deny(band, 'concurrency', undefined);
}

/** The overall run cap in force, across all repos, in every band. */
function runCapFor(input: ConcurrencyInput): number {
  const limits = input.limits ?? DEFAULT_RUN_LIMITS;
  if (inSprint(input)) return limits.sprint;
  return deadlineRunLimit({ daytime: limits.daytime, cap: limits.sprint, predictedCost: input.predictedCost, now: input.now, readings: input.readings });
}

/**
 * A five-hour warning blocks outside a sprint; a weekly warning is left to the weekly pace. Kevin (21 Dec): in a sprint
 * a five-hour warning does not block; only a limit or the 98% ceiling does.
 */
function warningDecision(band: Band, fiveHour: WindowReading | undefined, sprint: boolean): PacerDecision | undefined {
  if (sprint) return undefined;
  return fiveHour?.status === 'allowed_warning' ? deny(band, 'usage_warning', fiveHour.resetsAt) : undefined;
}

/** Kevin (22 Dec): a release needs this much of the five-hour block left; with less it waits for the reset. */
const RELEASE_HEADROOM = 0.03;

/**
 * Kevin (22 Dec): a release (the only caller that sets `skipWeeklyPace`, src/release/job.ts) with less than
 * RELEASE_HEADROOM of the five-hour block left, or whose predicted cost would pass the hard ceiling, is refused as
 * `release_waits_for_reset`, retrying at the reset, so the release job waits for it instead of failing or switching
 * to API credit (`daytime_reserve` is a usage reason in failover.ts).
 */
function releaseHeadroomDecision(input: PacerInput, band: Band, fiveHour: WindowReading | undefined): PacerDecision | undefined {
  if (input.skipWeeklyPace !== true || fiveHour === undefined) return undefined;
  const hasHeadroom = 1 - fiveHour.utilization >= RELEASE_HEADROOM;
  const fitsUnderCeiling = fiveHour.utilization + input.predictedCost <= HARD_CEILING;
  if (hasHeadroom && fitsUnderCeiling) return undefined;
  return deny(band, 'release_waits_for_reset', fiveHour.resetsAt);
}

function weeklyDecision(input: PacerInput, band: Band, readings: WindowReading[]): PacerDecision | undefined {
  const cost = input.predictedCost * WEEK_PER_FIVE_HOUR;
  const over = pacedWindows(readings).find((reading) => reading.utilization + cost > paceCeiling(reading, input.now, input.priority, inSprint(input)));
  if (over === undefined) return undefined;
  return deny(band, 'weekly_reserve', paceRetryAt(over, over.utilization + cost, input.priority, input.now, inSprint(input)) ?? over.resetsAt);
}

/** The hard ceiling near 100%, on both windows: nothing passes it, P0 and Kevin's override included. */
function hardCeilingDecision(input: PacerInput, band: Band, readings: WindowReading[]): PacerDecision | undefined {
  const weeklyCost = input.predictedCost * WEEK_PER_FIVE_HOUR;
  const week = pacedWindows(readings).find((reading) => reading.utilization + weeklyCost > HARD_CEILING);
  if (week !== undefined) return deny(band, 'weekly_reserve', week.resetsAt);
  const fiveHour = readings.find((reading) => reading.window === 'five_hour');
  if (fiveHour === undefined || fiveHour.utilization + input.predictedCost <= HARD_CEILING) return undefined;
  return deny(band, 'daytime_reserve', fiveHour.resetsAt);
}

/** Readings are lower bounds until their window resets, so stale ones still count against the ceiling. */
function fiveHourDecision(input: PacerInput, band: Band, fiveHour: WindowReading | undefined): PacerDecision | undefined {
  const utilization = fiveHour?.utilization ?? 0;
  // A sprint (weekly reset window) runs every five-hour window up to the hard ceiling; the hard ceiling and pauses still apply.
  const ceiling = inSprint(input) ? HARD_CEILING : Math.max(FIVE_HOUR_CEILING[band], input.fiveHourTarget ?? 0);
  if (utilization + input.predictedCost <= ceiling) return undefined;
  return deny(band, 'daytime_reserve', fiveHour?.resetsAt);
}

/**
 * BULLPEN-159: the verdict for a run that does not use the subscription (API credit or OpenRouter): no usage limit
 * applies, but the overall run ceiling does, P0 included, as in `decide`.
 */
export function decideOffSubscription(input: { now: Date; tz: string; activeRuns: number; priority: number; limits?: RunLimits; sprint?: boolean }): PacerDecision {
  const band = bandAt(input.now, input.tz);
  return concurrencyDecision({ activeRuns: input.activeRuns, now: input.now, predictedCost: 0, readings: [], limits: input.limits, sprint: input.sprint }, band) ?? { allow: true, band };
}

/**
 * Pure dispatch verdict. Order: pause and stale usage (everyone) → release headroom (releases) → hard ceiling
 * (everyone) → concurrency (everyone, P0 included) → P0 allowed → Kevin's override allowed → five-hour warning (outside a sprint) → weekly pace → five-hour ceiling (reported as
 * `daytime_reserve` in every band).
 */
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
  const weekly = input.skipWeeklyPace === true ? undefined : weeklyDecision(input, band, estimated);
  const refusal = warningDecision(band, fiveHour, inSprint(input)) ?? weekly ?? fiveHourDecision(input, band, fiveHour);
  return refusal ?? { allow: true, band };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? DEFAULT_PREDICTED_COST;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** Median five-hour delta of the last 10 runs that recorded one; 0.10 when none has. */
export function predictedRunCost(db: DatabaseSync): number {
  const rows = db.prepare('SELECT usage_delta FROM runs WHERE usage_delta IS NOT NULL ORDER BY started_at DESC LIMIT ?').all(PREDICTED_COST_RUNS);
  if (rows.length === 0) return DEFAULT_PREDICTED_COST;
  return median(rows.map((row) => costedAsDefault(Number(row['usage_delta']))));
}

/** BULLPEN-313 / BULLPEN-355: a delta below NEAR_ZERO_DELTA is costed as a default run; real small costs count as recorded. */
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
  /** BULLPEN-157: the refresh in flight; a burst of starts waits on this one instead of refusing or probing again. */
  private refresh: Promise<void> | undefined;

  constructor(private readonly deps: PacerDeps) {}

  /** Verdict for one dispatch. Clears an expired pause (logging `usage_resume`) and probes stale usage first. */
  async admit(input: { priority: number; activeRuns: number; override?: boolean; skipWeeklyPace?: boolean; skipConcurrency?: boolean }): Promise<PacerDecision> {
    this.resumeIfExpired();
    await this.probeIfStale();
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
      limits: liveRunLimits(this.deps.db, this.deps.limits ?? DEFAULT_RUN_LIMITS),
      sprint: isSprintNow(this.deps.db, now),
      ...this.targetInput(now),
    });
    this.lastDecision = this.withRefreshFailure(decision);
    return this.lastDecision;
  }

  /**
   * BULLPEN-157: still stale after `probeIfStale` means the latest refresh failed (a successful one stays fresh for
   * 15 min, longer than the 5-min refresh interval). Say so, and retry when the next refresh may run.
   */
  private withRefreshFailure(decision: PacerDecision): PacerDecision {
    if (decision.allow || decision.reason !== 'stale_usage' || this.deps.probe === undefined || this.lastProbeAtMs === undefined) return decision;
    if (this.deps.probe.available?.() === false) return { ...decision, usageRefresh: 'unavailable' };
    return { ...decision, retryAt: Math.ceil((this.lastProbeAtMs + PROBE_INTERVAL_MS) / 1000), usageRefresh: 'failed' };
  }

  /** Stores readings; any rejected window pauses dispatch until its reset + 120 s (or 30 min without one). */
  observe(readings: WindowReading[]): void {
    if (readings.length === 0) return;
    updateDailyPace(this.deps.db, readings, this.deps.tz);
    recordReadings(this.deps.db, readings);
    for (const reading of readings) {
      if (reading.status !== 'rejected') {
        this.clearPauseIfLifted(reading);
        continue;
      }
      this.extendPause(readingPauseEnd(reading), `${reading.window} rejected`);
    }
  }

  /**
   * BULLPEN-295: a fresh allowed reading for the window that caused a pause lifts it, so a manual limit reset resumes
   * dispatch at once instead of at the old reset time. A `limit_hit` pause names no window and is left to its time.
   */
  private clearPauseIfLifted(reading: WindowReading): void {
    const pause = this.pauseState();
    if (pause.pausedUntil === undefined || pause.reason !== `${reading.window} rejected`) return;
    // Another window still rejected keeps the pause: the one a reset lifted is not the only limit in force.
    const others = latestReadings(this.deps.db, this.deps.now()).filter((other) => other.window !== reading.window);
    if (others.some((other) => other.status === 'rejected')) return;
    // BULLPEN-295 review: only a reading taken after the pause was set lifts it.
    if (!this.readingPostdatesPause(reading)) return;
    this.writePause(undefined, undefined);
    this.event('usage_resume', { pausedUntil: pause.pausedUntil, reason: pause.reason, lifted: reading.window });
  }

  /** BULLPEN-295 review: the reading was observed after the latest pause was set, or it shows utilization fell since the last stored reading. */
  private readingPostdatesPause(reading: WindowReading): boolean {
    const row = this.deps.db.prepare("SELECT json_extract(payload, '$.setAt') AS set_at FROM events WHERE actor = ? AND kind = 'usage_pause' ORDER BY id DESC LIMIT 1").get(PACER_ACTOR);
    const setAt = row?.['set_at'];
    if (typeof setAt !== 'string') return true;
    return Date.parse(reading.observedAt) >= Date.parse(setAt);
  }

  /** A coordinator stopped on a usage limit. */
  onLimitHit(resetsAt: number | undefined): void {
    this.extendPause(pauseEnd(resetsAt, this.deps.now()), LIMIT_HIT_REASON);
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

  /** BULLPEN-146: stores Kevin's five-hour target until `untilSec`; after that normal pacing returns on its own. */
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

  /** BULLPEN-259: every run (subscription or not, conservatively) started in the last 7 days. */
  private recentRuns(now: Date): RecordedRun[] {
    const since = new Date(now.getTime() - WEEK_MS).toISOString();
    const rows = this.deps.db.prepare('SELECT started_at, ended_at FROM runs WHERE started_at > ?').all(since);
    return rows.map((row) => ({ startedAt: String(row['started_at']), endedAt: row['ended_at'] === null ? undefined : String(row['ended_at']) }));
  }

  private telemetry(readings: WindowReading[], pause: PauseState, now: Date): UsageTelemetry {
    const newest = readings.map((reading) => reading.observedAt).sort().at(-1);
    const at = newest === undefined ? {} : { lastReadingAt: newest };
    const predictedCost = predictedRunCost(this.deps.db);
    const estimated = estimatedReadings({ now, predictedCost, recentRuns: this.recentRuns(now) }, readings, readings.find((reading) => reading.window === 'five_hour'));
    // As decide's hard ceiling: exhausted once the next run (at the predicted cost) would pass it.
    const nextRun = (reading: WindowReading) => reading.utilization + predictedCost * (reading.window === 'five_hour' ? 1 : WEEK_PER_FIVE_HOUR);
    const atCeiling = estimated.find((reading) => reading.status === 'rejected' || nextRun(reading) > HARD_CEILING);
    if ((pause.pausedUntil !== undefined && pause.pausedUntil > nowSeconds(now)) || atCeiling !== undefined) {
      const why = atCeiling === undefined ? (pause.reason ?? 'usage pause') : `${atCeiling.window} at ${Math.round(atCeiling.utilization * 100)}%`;
      return { state: 'exhausted', detail: `Usage limit reached (${why}): new subscription runs wait for the reset.`, ...at };
    }
    if (hasFreshUsage(readings, now, readings.find((reading) => reading.window === 'five_hour'))) return { state: 'normal', detail: 'Usage readings are fresh.', ...at };
    const miss = this.deps.probe?.lastMiss?.();
    const cause = miss === undefined ? '' : ` Probe: ${miss}.`;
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

  /** Keeps the later of the stored and the new pause end, and logs `usage_pause` only when it moves. */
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

  /**
   * Refreshes usage when there is no five-hour reading from the last 15 min, at most once every 5 min. Starts that
   * arrive while a refresh runs wait for it, so a burst of starts makes one refresh (BULLPEN-157).
   */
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

  /** A failing probe leaves usage unknown (the stale rule decides) and is logged. */
  private async runProbe(probe: () => Promise<WindowReading[] | undefined>): Promise<WindowReading[] | undefined> {
    try {
      return await probe();
    } catch (error) {
      this.event('error', { stage: 'usage_probe', message: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  /** A `usage_pause` event in the last 5 h. */
  /**
   * BULLPEN-259 (stale-pause deadlock): a pause counts as recent only while it has not ended. A pause that ended an
   * hour ago kept every daytime start refused for five hours, and with no fresh reading and no run, nothing refreshed it.
   */
  private hadRecentPause(now: Date): boolean {
    const since = new Date(now.getTime() - RECENT_PAUSE_MS).toISOString();
    const rows = this.deps.db.prepare("SELECT ts, payload FROM events WHERE kind = 'usage_pause' AND ts >= ? AND id > ?").all(since, this.lastResumeId());
    const nowS = nowSeconds(now);
    // An unreadable pause has no end, so it stays recent for the whole lookback.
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
