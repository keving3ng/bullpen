import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';
import { clockTime, failoverStatusLine } from './usage/failover.js';
import type { FailoverCaps } from './usage/failover.js';
import { writeProviderSwitch } from './usage/failover-switches.js';

/**
 * BULLPEN-159: Kevin's `/apicredit on|off`, `/openrouter on|off` and `/openrouter on <N>h` (N from 1 to 72): the
 * switches of the usage failover tiers. Exact text only; the owner-command router sends any other `/apicredit...` or
 * `/openrouter...` the syntax reply, so it never reaches Leon. Leon has no tool that changes either switch.
 */

const APICREDIT_PATTERN = /^\/apicredit (on|off)$/;
const OPENROUTER_PATTERN = /^\/openrouter (on|off)$/;
const OPENROUTER_TIMED_PATTERN = /^\/openrouter on (\d{1,2})h$/;
const MIN_HOURS = 1;
const MAX_HOURS = 72;
const MS_PER_HOUR = 60 * 60 * 1000;
const KEVIN_ACTOR = 'kevin';
export const APICREDIT_SYNTAX_REPLY = 'Use exactly /apicredit on or /apicredit off.';
export const OPENROUTER_SYNTAX_REPLY = 'Use exactly /openrouter on, /openrouter on <N>h (N from 1 to 72) or /openrouter off, for example /openrouter on 6h.';

export interface FailoverCommandDeps {
  caps: FailoverCaps;
  tz: string;
  now: () => Date;
}

type Change = { provider: 'anthropic' | 'openrouter'; on: boolean; hours: number | undefined };

function parseChange(text: string): Change | undefined {
  const apiCredit = APICREDIT_PATTERN.exec(text)?.[1];
  if (apiCredit !== undefined) return { provider: 'anthropic', on: apiCredit === 'on', hours: undefined };
  const openrouter = OPENROUTER_PATTERN.exec(text)?.[1];
  if (openrouter !== undefined) return { provider: 'openrouter', on: openrouter === 'on', hours: undefined };
  const digits = OPENROUTER_TIMED_PATTERN.exec(text)?.[1];
  if (digits === undefined) return undefined;
  const hours = Number(digits);
  return hours >= MIN_HOURS && hours <= MAX_HOURS ? { provider: 'openrouter', on: true, hours } : undefined;
}

function apiCreditReply(on: boolean, caps: FailoverCaps): string {
  if (!on) return 'API credit is off: when the subscription has no room for a start, the work waits for it. Reply /apicredit on to use the credit again.';
  if (caps.apiCreditMonthlyUsd <= 0) return 'API credit is on, but BULLPEN_API_CREDIT_MONTHLY_USD is 0, so it is still not used.';
  return 'API credit is on: when the subscription has no room for a start, it runs on the plan\'s API credit instead.';
}

function openrouterReply(change: Change, untilMs: number | undefined, tz: string): string {
  if (!change.on) return 'OpenRouter is off: no run uses it. Reply /openrouter on to allow it again.';
  const when = untilMs === undefined ? 'OpenRouter is on' : `OpenRouter is on for ${change.hours ?? 0} h, until ${clockTime(new Date(untilMs), tz)}, then off`;
  return `${when}: a ticket you name yourself may run on it when the subscription and the API credit both have no room.`;
}

/** The reply to an exact failover command, or undefined when `text` is not one. */
export function handleFailoverCommand(db: DatabaseSync, redactor: Redactor, text: string, deps: FailoverCommandDeps): string | undefined {
  const change = parseChange(text);
  if (change === undefined) return undefined;
  const now = deps.now();
  const untilMs = change.hours === undefined ? undefined : now.getTime() + change.hours * MS_PER_HOUR;
  writeProviderSwitch(db, change.provider, change.on, untilMs, now);
  const command = `${change.provider === 'anthropic' ? 'apicredit' : 'openrouter'}_${change.on ? 'on' : 'off'}`;
  appendEvent(db, redactor, { actor: KEVIN_ACTOR, kind: 'answer', payload: { command, ...(change.hours === undefined ? {} : { hours: change.hours }) } });
  const reply = change.provider === 'anthropic' ? apiCreditReply(change.on, deps.caps) : openrouterReply(change, untilMs, deps.tz);
  return `${reply} ${failoverStatusLine(db, deps.caps, now, deps.tz)}`;
}
