import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_TZ, MAX_RUN_LIMIT } from './config.js';
import { errorMessage } from './errors.js';
import { localParts } from './scheduler/schedule.js';
import { appendEvent } from './store/events.js';
import { clearLiveOverride, readLiveOverride, writeLiveOverride } from './store/live-overrides.js';
import type { LiveOverride, LiveOverrideName } from './store/live-overrides.js';
import type { Redactor } from './store/redact.js';
import { withDailyPace } from './usage/daily-pace.js';
import { clockTime } from './usage/failover.js';
import { areStartsPaused, BECKWITH_MAX_RUNS, isBeckwithAlways, isSprintNow, liveBeckwithRunLimit } from './usage/live-limits.js';
import { currentRunCeiling, DEFAULT_RUN_LIMITS, predictedRunCost } from './usage/pacer.js';
import type { RunLimits } from './usage/pacer.js';
import { latestReadings } from './usage/readings.js';
import { readPlanSettings } from './usage/plan-settings.js';
import { isWeeklyPaceTight } from './usage/weekly-pace.js';

const AUTO = 'auto';
const SPRINT_PATTERN = /^\/sprint(?: (on|off|auto))?$/;
const RUN_LIMIT_PATTERN = /^\/runlimit(?: (.+))?$/;
const BECKWITH_RUN_LIMIT_PATTERN = /^\/runlimit [Bb]eckwith(?: (.+))?$/;
const BECKWITH_MODE_PATTERN = /^\/beckwith(?: (always|sprint))?$/;
const STARTS_PATTERN = /^\/(pause|resume)$/;
const WHOLE_NUMBER_PATTERN = /^[1-9]\d*$/;
const KEVIN_ACTOR = 'kevin';
type BeckwithMode = 'always' | 'sprint';
type SprintSetting = 'on' | 'off' | typeof AUTO;
const SPRINT_VALUES: Record<SprintSetting, number | undefined> = { on: 1, off: 0, auto: undefined };
export const SPRINT_COMMAND_WORD = 'sprint';
export const RUN_LIMIT_COMMAND_WORD = 'runlimit';
export const BECKWITH_COMMAND_WORD = 'beckwith';
export const BECKWITH_SYNTAX_REPLY = 'Type exactly /beckwith always, /beckwith sprint or /beckwith.';
export const STARTS_COMMAND_WORDS: readonly string[] = ['pause', 'resume'];
export const STARTS_SYNTAX_REPLY = 'Type exactly /pause or /resume. Type /sprint to see the current state.';
export const SPRINT_SYNTAX_REPLY = 'Type exactly /sprint on, /sprint off, /sprint auto or /sprint.';
export const RUN_LIMIT_SYNTAX_REPLY = `Type exactly /runlimit <N> (N from 1 to ${MAX_RUN_LIMIT}), /runlimit auto or /runlimit, for example /runlimit 5.`;
export const BECKWITH_RUN_LIMIT_SYNTAX_REPLY = `Type exactly /runlimit beckwith <N> (N from 1 to ${BECKWITH_MAX_RUNS}), /runlimit beckwith auto or /runlimit.`;
const BECKWITH_RUN_LIMIT_REFUSAL = `Beckwith's launcher takes at most ${BECKWITH_MAX_RUNS} runs at once, so its run limit must be a whole number from 1 to ${BECKWITH_MAX_RUNS}, or auto; nothing changed.`;
const RUN_LIMIT_REFUSAL = `The run limit must be a whole number from 1 to ${MAX_RUN_LIMIT}, or auto, for example /runlimit 5. Nothing changed.`;

export interface LiveOverrideCommandDeps {
  limits: RunLimits;
  tz: string;
  now: () => Date;
  beckwithConfigured: boolean;
}

export const DEFAULT_LIVE_OVERRIDE_DEPS: LiveOverrideCommandDeps = { limits: DEFAULT_RUN_LIMITS, tz: DEFAULT_TZ, now: () => new Date(), beckwithConfigured: false };

function onOff(on: boolean): 'on' | 'off' {
  return on ? 'on' : 'off';
}

function origin(override: LiveOverride | undefined, tz: string): string {
  if (override === undefined) return AUTO;
  const { year, month, day } = localParts(override.setAt, tz);
  const date = [year, month, day].map((part) => String(part).padStart(2, '0')).join('-');
  return `set by ${override.setBy} ${date} ${clockTime(override.setAt, tz)}`;
}

function startsStatus(db: DatabaseSync, tz: string): string {
  const pause = readLiveOverride(db, 'starts_paused');
  if (pause === undefined) return 'Automatic starts are running.';
  return `Automatic starts are paused (${origin(pause, tz)}). Your own starts and releases still go; type /resume to lift it.`;
}

function weeklyPaceStatus(db: DatabaseSync, now: Date, tz: string): string {
  if (isSprintNow(db, now)) return ' The daily usage cap is lifted while sprint mode is on; nothing passes 98% of the week.';
  const readings = withDailyPace(db, latestReadings(db, now), now, tz);
  const weeklyRunCost = predictedRunCost(db) * readPlanSettings(db).weekShare;
  return isWeeklyPaceTight(readings, now, false, weeklyRunCost) ? ' The weekly pace holds back P2 and P3 starts now, whatever the run limit.' : '';
}

function beckwithModeStatus(db: DatabaseSync, tz: string): string {
  const always = readLiveOverride(db, 'beckwith_always');
  if (always === undefined) return 'Beckwith takes runs only while sprint mode is on.';
  return `Beckwith takes runs every day, with sprint mode on or off (${origin(always, tz)}).`;
}

function runLimitStatus(db: DatabaseSync, now: Date, deps: LiveOverrideCommandDeps): string {
  const jonas = `${currentRunCeiling(db, now, deps.limits)} (${origin(readLiveOverride(db, 'run_limit'), deps.tz)})`;
  if (!deps.beckwithConfigured) return `Run limit is ${jonas}.`;
  return `Run limit on Jonas is ${jonas}. Run limit on beckwith is ${liveBeckwithRunLimit(db)} (${origin(readLiveOverride(db, 'beckwith_run_limit'), deps.tz)}). ${beckwithModeStatus(db, deps.tz)}`;
}

export function liveOverrideStatus(db: DatabaseSync, deps: LiveOverrideCommandDeps): string {
  const now = deps.now();
  const sprint = `Sprint mode is ${onOff(isSprintNow(db, now))} (${origin(readLiveOverride(db, 'sprint'), deps.tz)}).`;
  return `${sprint} ${runLimitStatus(db, now, deps)} ${startsStatus(db, deps.tz)}${weeklyPaceStatus(db, now, deps.tz)}`;
}

interface OverrideChange {
  name: LiveOverrideName;
  value: number | undefined;
  old: string | number;
  wanted: string | number;
}

function store(db: DatabaseSync, { name, value }: OverrideChange, now: Date): void {
  if (value === undefined) clearLiveOverride(db, name);
  else writeLiveOverride(db, name, { value, setBy: KEVIN_ACTOR, setAt: now });
}

function rollbackAndRethrow(db: DatabaseSync, cause: unknown): never {
  try {
    db.exec('ROLLBACK');
  } catch (rollbackError) {
    throw new AggregateError([cause, rollbackError], errorMessage(cause), { cause });
  }
  throw cause;
}

function storeAndLog(db: DatabaseSync, redactor: Redactor, change: OverrideChange, now: Date): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    store(db, change, now);
    appendEvent(db, redactor, { actor: KEVIN_ACTOR, kind: 'answer', payload: { command: change.name, old: change.old, new: change.wanted } });
    db.exec('COMMIT');
  } catch (error) {
    rollbackAndRethrow(db, error);
  }
}

function setSprint(db: DatabaseSync, redactor: Redactor, wanted: SprintSetting, now: Date): void {
  storeAndLog(db, redactor, { name: 'sprint', value: SPRINT_VALUES[wanted], old: onOff(isSprintNow(db, now)), wanted }, now);
}

function setRunLimit(db: DatabaseSync, redactor: Redactor, wanted: number | typeof AUTO, deps: LiveOverrideCommandDeps): void {
  const now = deps.now();
  const value = wanted === AUTO ? undefined : wanted;
  storeAndLog(db, redactor, { name: 'run_limit', value, old: currentRunCeiling(db, now, deps.limits), wanted }, now);
}

function setBeckwithRunLimit(db: DatabaseSync, redactor: Redactor, wanted: number | typeof AUTO, now: Date): void {
  const value = wanted === AUTO ? undefined : wanted;
  storeAndLog(db, redactor, { name: 'beckwith_run_limit', value, old: liveBeckwithRunLimit(db), wanted }, now);
}

function currentBeckwithMode(db: DatabaseSync): BeckwithMode {
  return isBeckwithAlways(db) ? 'always' : 'sprint';
}

function setBeckwithMode(db: DatabaseSync, redactor: Redactor, wanted: BeckwithMode, now: Date): void {
  storeAndLog(db, redactor, { name: 'beckwith_always', value: wanted === 'always' ? 1 : undefined, old: currentBeckwithMode(db), wanted }, now);
}

function pausedOrRunning(paused: boolean): 'paused' | 'running' {
  return paused ? 'paused' : 'running';
}

function setStartsPaused(db: DatabaseSync, redactor: Redactor, paused: boolean, now: Date): void {
  storeAndLog(db, redactor, { name: 'starts_paused', value: paused ? 1 : undefined, old: pausedOrRunning(areStartsPaused(db)), wanted: pausedOrRunning(paused) }, now);
}

function isSprintSetting(word: string | undefined): word is SprintSetting {
  return word === 'on' || word === 'off' || word === AUTO;
}

function isBeckwithMode(word: string | undefined): word is BeckwithMode {
  return word === 'always' || word === 'sprint';
}

function parseRunLimit(text: string, max: number): number | typeof AUTO | undefined {
  if (text === AUTO) return AUTO;
  if (!WHOLE_NUMBER_PATTERN.test(text)) return undefined;
  const limit = Number(text);
  return limit <= max ? limit : undefined;
}

function handleBeckwithRunLimit(db: DatabaseSync, redactor: Redactor, wanted: string | undefined, deps: LiveOverrideCommandDeps): string {
  if (wanted === undefined) return liveOverrideStatus(db, deps);
  const limit = parseRunLimit(wanted, BECKWITH_MAX_RUNS);
  if (limit === undefined) return BECKWITH_RUN_LIMIT_REFUSAL;
  setBeckwithRunLimit(db, redactor, limit, deps.now());
  return liveOverrideStatus(db, deps);
}

function handleBeckwithMode(db: DatabaseSync, redactor: Redactor, wanted: string | undefined, deps: LiveOverrideCommandDeps): string {
  if (isBeckwithMode(wanted)) setBeckwithMode(db, redactor, wanted, deps.now());
  return liveOverrideStatus(db, deps);
}

export function handleLiveOverrideCommand(db: DatabaseSync, redactor: Redactor, text: string, deps: LiveOverrideCommandDeps): string | undefined {
  const starts = STARTS_PATTERN.exec(text);
  if (starts !== null) {
    setStartsPaused(db, redactor, starts[1] === 'pause', deps.now());
    return liveOverrideStatus(db, deps);
  }
  const mode = BECKWITH_MODE_PATTERN.exec(text);
  if (mode !== null) return handleBeckwithMode(db, redactor, mode[1], deps);
  const beckwith = BECKWITH_RUN_LIMIT_PATTERN.exec(text);
  if (beckwith !== null) return handleBeckwithRunLimit(db, redactor, beckwith[1], deps);
  const sprint = SPRINT_PATTERN.exec(text);
  const runLimit = RUN_LIMIT_PATTERN.exec(text);
  if (sprint === null && runLimit === null) return undefined;
  const wantedSprint = sprint?.[1];
  if (isSprintSetting(wantedSprint)) setSprint(db, redactor, wantedSprint, deps.now());
  const wantedLimit = runLimit?.[1];
  if (wantedLimit !== undefined) {
    const limit = parseRunLimit(wantedLimit, MAX_RUN_LIMIT);
    if (limit === undefined) return RUN_LIMIT_REFUSAL;
    setRunLimit(db, redactor, limit, deps);
  }
  return liveOverrideStatus(db, deps);
}
