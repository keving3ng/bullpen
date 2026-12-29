import { localParts } from '../scheduler/schedule.js';
import type { PacerDenial } from '../usage/pacer.js';
import { blockingFindingLines } from './refusal-report.js';
import type { ReleaseOutcome } from './store.js';

export type NothingToShip = 'live' | 'final';

export interface ReleaseNowView {
  latest: ReleaseOutcome | undefined;
  releasing: boolean;
  earlierOpen: boolean;
  nothingToShip: NothingToShip | undefined;
  waitingForRuns: readonly string[];
  waitWords: string | undefined;
  usage: UsageWait | undefined;
  tz: string;
  waitExpired: boolean;
  watchExpired: boolean;
}

export type UsageWait = { kind: 'room'; at: Date } | { kind: 'no_time' } | { kind: 'no_credential' };

export interface UsageDenial {
  reason: PacerDenial;
  retryAt: number | undefined;
}

export interface ReleaseNowStatus {
  text: string;
  done: boolean;
}

const MAX_REASON_CHARS = 200;
const LIVE_TEXT = "Bullpen's release is live and healthy.";
const RELEASING_TEXT = "Bullpen is releasing now: the tests, the reviewer and Keg's checks are running. New automatic ticket starts are held until it is done.";
const SUBMITTED_TEXT = "Keg accepted Bullpen's release and is deploying it. If it needs your tap, Keg asks in its own message. Bullpen sends a new message once the release is live or has failed.";
const STOPPED_WATCHING_TEXT = "Bullpen stopped watching this release after a day. Keg's own messages say whether it went live.";
const EARLIER_TEXT = "An earlier Bullpen release is still with Keg, waiting for your tap or deploying. This release goes as soon as it is done.";
const NOTHING_TEXTS: Record<NothingToShip, string> = {
  live: 'Nothing to release: every change on main is already live.',
  final: "Nothing to release: main's newest change already had its release, and Bullpen does not try the same change twice. It releases again once main moves.",
};
const CHECKING_TEXT = 'Bullpen is getting the release ready.';
const NOT_READY_REASON = 'the release could not get ready';
const NO_TIME_REASON = 'waiting for usage: Claude has no room for the release reviewer, and Bullpen does not know when room returns';
const NO_CREDENTIAL_REASON = 'waiting for a Claude credential: none is available for the release reviewer';
const ROOM_DENIALS: readonly PacerDenial[] = ['usage_warning', 'release_waits_for_reset', 'weekly_reserve', 'daytime_reserve'];
const MS_PER_SECOND = 1000;

export function usageWaitOf(denial: UsageDenial | undefined): UsageWait {
  if (denial === undefined) return { kind: 'no_credential' };
  if (denial.retryAt === undefined || !ROOM_DENIALS.includes(denial.reason)) return { kind: 'no_time' };
  return { kind: 'room', at: new Date(denial.retryAt * MS_PER_SECOND) };
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= MAX_REASON_CHARS ? flat : `${flat.slice(0, MAX_REASON_CHARS - 1)}…`;
}

function endedStatus(latest: ReleaseOutcome | undefined): ReleaseNowStatus | undefined {
  if (latest?.state === 'succeeded') return { text: LIVE_TEXT, done: true };
  if (latest?.state !== 'failed') return undefined;
  const reason = latest.reason === undefined ? '' : `: ${oneLine(latest.reason)}`;
  return { text: `Bullpen's release did not go live${reason}. Its tickets stay open.${blockingFindingLines(latest.findings)}`, done: true };
}

function goingStatus(view: ReleaseNowView): ReleaseNowStatus | undefined {
  if (view.releasing || view.latest?.state === 'preparing') return { text: RELEASING_TEXT, done: false };
  const waitsOnKeg = view.latest?.state === 'submitted' || (view.latest === undefined && view.earlierOpen);
  if (!waitsOnKeg) return undefined;
  if (view.watchExpired) return { text: STOPPED_WATCHING_TEXT, done: true };
  return { text: view.latest === undefined ? EARLIER_TEXT : SUBMITTED_TEXT, done: false };
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}

function weekdayClock(at: Date, tz: string): string {
  const parts = localParts(at, tz);
  const weekday = `${parts.weekday.charAt(0).toUpperCase()}${parts.weekday.slice(1)}`;
  return `${weekday} ${twoDigits(parts.hour)}:${twoDigits(parts.minute)}`;
}

function usageReason(usage: UsageWait, tz: string): string {
  if (usage.kind === 'no_credential') return NO_CREDENTIAL_REASON;
  if (usage.kind === 'no_time') return NO_TIME_REASON;
  return `waiting for usage; room returns at ${weekdayClock(usage.at, tz)}`;
}

function runsText(tickets: readonly string[]): string {
  const finish = tickets.length === 1 ? 'this run finishes' : 'these runs finish';
  return `Bullpen will release as soon as ${finish}: ${tickets.join(', ')}. New automatic ticket starts are held until then.`;
}

function waitingText(view: ReleaseNowView): string {
  if (view.waitingForRuns.length > 0) return runsText(view.waitingForRuns);
  if (view.waitWords !== undefined) return `Bullpen's release is waiting: ${view.waitWords}. It goes as soon as that clears.`;
  if (view.usage !== undefined) return `Bullpen's release is ${usageReason(view.usage, view.tz)}. It goes as soon as that clears.`;
  return CHECKING_TEXT;
}

function gaveUpReason(view: ReleaseNowView): string {
  if (view.waitingForRuns.length > 0) return `these runs are still going: ${view.waitingForRuns.join(', ')}`;
  if (view.waitWords !== undefined) return view.waitWords;
  if (view.usage !== undefined) return usageReason(view.usage, view.tz);
  return NOT_READY_REASON;
}

export function releaseNowStatus(view: ReleaseNowView): ReleaseNowStatus {
  const ended = endedStatus(view.latest);
  if (ended !== undefined) return ended;
  const going = goingStatus(view);
  if (going !== undefined) return going;
  if (view.nothingToShip !== undefined) return { text: NOTHING_TEXTS[view.nothingToShip], done: true };
  if (view.waitExpired) return { text: `Bullpen stopped waiting to release: ${gaveUpReason(view)}. New automatic ticket starts are no longer held for it; the regular release check keeps trying.`, done: true };
  return { text: waitingText(view), done: false };
}
