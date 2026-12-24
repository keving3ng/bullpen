import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_TZ, MAX_RUN_LIMIT } from './config.js';
import { localParts } from './scheduler/schedule.js';
import { appendEvent } from './store/events.js';
import { readLiveOverride, writeLiveOverride } from './store/live-overrides.js';
import type { LiveOverride } from './store/live-overrides.js';
import type { Redactor } from './store/redact.js';
import { clockTime } from './usage/failover.js';
import { isSprintNow } from './usage/live-limits.js';
import { currentRunCeiling, DEFAULT_RUN_LIMITS } from './usage/pacer.js';
import type { RunLimits } from './usage/pacer.js';

const SPRINT_PATTERN = /^\/sprint(?: (on|off))?$/;
const RUN_LIMIT_PATTERN = /^\/runlimit(?: (.+))?$/;
const WHOLE_NUMBER_PATTERN = /^[1-9]\d*$/;
const KEVIN_ACTOR = 'kevin';
export const SPRINT_COMMAND_WORD = 'sprint';
export const RUN_LIMIT_COMMAND_WORD = 'runlimit';
export const SPRINT_SYNTAX_REPLY = 'Type exactly /sprint on, /sprint off or /sprint.';
export const RUN_LIMIT_SYNTAX_REPLY = `Type exactly /runlimit <N> (N from 1 to ${MAX_RUN_LIMIT}) or /runlimit, for example /runlimit 5.`;
const RUN_LIMIT_REFUSAL = `The run limit must be a whole number from 1 to ${MAX_RUN_LIMIT}, for example /runlimit 5. Nothing changed.`;

export interface LiveOverrideCommandDeps {
  limits: RunLimits;
  tz: string;
  now: () => Date;
}

export const DEFAULT_LIVE_OVERRIDE_DEPS: LiveOverrideCommandDeps = { limits: DEFAULT_RUN_LIMITS, tz: DEFAULT_TZ, now: () => new Date() };

function onOff(on: boolean): 'on' | 'off' {
  return on ? 'on' : 'off';
}

function origin(override: LiveOverride | undefined, tz: string): string {
  if (override === undefined) return 'default';
  const { year, month, day } = localParts(override.setAt, tz);
  const date = [year, month, day].map((part) => String(part).padStart(2, '0')).join('-');
  return `set by ${override.setBy} ${date} ${clockTime(override.setAt, tz)}`;
}

function statusReply(db: DatabaseSync, deps: LiveOverrideCommandDeps): string {
  const now = deps.now();
  const sprint = `Sprint mode is ${onOff(isSprintNow(db, now))} (${origin(readLiveOverride(db, 'sprint'), deps.tz)}).`;
  const runLimit = `Run limit is ${currentRunCeiling(db, now, deps.limits)} (${origin(readLiveOverride(db, 'run_limit'), deps.tz)}).`;
  return `${sprint} ${runLimit}`;
}

function setSprint(db: DatabaseSync, redactor: Redactor, on: boolean, now: Date): void {
  const old = onOff(isSprintNow(db, now));
  writeLiveOverride(db, 'sprint', { value: on ? 1 : 0, setBy: KEVIN_ACTOR, setAt: now });
  appendEvent(db, redactor, { actor: KEVIN_ACTOR, kind: 'answer', payload: { command: 'sprint', old, new: onOff(on) } });
}

function setRunLimit(db: DatabaseSync, redactor: Redactor, limit: number, deps: LiveOverrideCommandDeps): void {
  const now = deps.now();
  const old = currentRunCeiling(db, now, deps.limits);
  writeLiveOverride(db, 'run_limit', { value: limit, setBy: KEVIN_ACTOR, setAt: now });
  appendEvent(db, redactor, { actor: KEVIN_ACTOR, kind: 'answer', payload: { command: 'run_limit', old, new: limit } });
}

function parseRunLimit(text: string): number | undefined {
  if (!WHOLE_NUMBER_PATTERN.test(text)) return undefined;
  const limit = Number(text);
  return limit <= MAX_RUN_LIMIT ? limit : undefined;
}

export function handleLiveOverrideCommand(db: DatabaseSync, redactor: Redactor, text: string, deps: LiveOverrideCommandDeps): string | undefined {
  const sprint = SPRINT_PATTERN.exec(text);
  const runLimit = RUN_LIMIT_PATTERN.exec(text);
  if (sprint === null && runLimit === null) return undefined;
  const wantedSprint = sprint?.[1];
  if (wantedSprint !== undefined) setSprint(db, redactor, wantedSprint === 'on', deps.now());
  const wantedLimit = runLimit?.[1];
  if (wantedLimit !== undefined) {
    const limit = parseRunLimit(wantedLimit);
    if (limit === undefined) return RUN_LIMIT_REFUSAL;
    setRunLimit(db, redactor, limit, deps);
  }
  return statusReply(db, deps);
}
