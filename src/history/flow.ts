import { AWAITING_RELEASE_ACTION } from '../coordinator/finalize.js';
import { APPROVAL_WAIT_MARKER } from '../coordinator/self-deploy-record.js';
import { isRecord } from '../errors.js';
import { statusSetBy } from './finish.js';
import type { TaskEvent } from './records.js';
import { rounded, UNKNOWN } from './shipped.js';
import type { Known } from './shipped.js';

/**
 * BULLPEN-267: where work waits between implementation and a healthy release, from the same Workbench event log the
 * scoreboard reads (BULLPEN-96). Each ticket is in one stage at a time:
 * - queued: Ready; active: claimed or in progress;
 * - implemented and verified: done, but no healthy release on record (a merge, a docs change, an approved review);
 * - waiting for release: merged and blocked on the release job or on Kevin's release tap;
 * - live: done with a release id and a passed health check in its result: a merge alone is never live;
 * - external: blocked on anything else (Kevin, another person, another ticket, a failed check) or in Kevin's review.
 * Times the log does not hold are unknown, never guessed.
 */
export const STAGES = ['queued', 'active', 'implemented_verified', 'waiting_for_release', 'live', 'external'] as const;
export type Stage = (typeof STAGES)[number];
export type StageCounts = Record<Stage, number>;

/** A median over the tickets whose record says, out of `tickets`. */
export interface FlowMeasure {
  value: Known<number>;
  known: number;
  tickets: number;
}

export interface FlowWindow {
  days: number;
  /** ISO instants. */
  from: string;
  to: string;
  /** Tickets that entered each stage in the window, each ticket once per stage however often it re-entered. */
  entered: StageCounts;
  /** First claim to first finished (done, waiting for release or handed in for review), over tickets finished in the window. */
  implementation_hours: FlowMeasure;
  /** First wait for release to live, over tickets live in the window; unknown when the run released it itself. */
  release_wait_hours: FlowMeasure;
}

export interface Flow {
  /** Tickets in each stage now. */
  now: StageCounts;
  /** Shortest first. */
  windows: FlowWindow[];
}

/** Ticket timeline: when it entered each stage (epoch seconds, oldest first) and where it is now. */
export interface Timeline {
  stage: Stage | undefined;
  entries: ReadonlyMap<Stage, readonly number[]>;
  /** First hand-in for Kevin's review: the implementation was finished then, whatever he decided later. */
  handedIn: number | undefined;
}

const WINDOW_DAYS = [7, 30] as const;
const DAY_SECONDS = 24 * 60 * 60;
const SECONDS_PER_HOUR = 3_600;
const MS_PER_SECOND = 1_000;
const HOUR_DECIMALS = 10;
const CLAIM_KINDS = new Set(['claim', 'claim_resumed', 'claim_recovered', 'claim_transferred']);
/** A Workbench handoff (finalize.ts): merged, waiting for the operator's release. */
const OPERATOR_RELEASE_ACTION = /^Operator: prepare .* release approval$/;
/** A health check that passed: Keg's watch, or an HTTP 2xx. "pushed to main" and the like are not. */
const HEALTHY = /\bwatch passed\b|\bHTTP 2\d\d\b/i;
const KEG_RELEASE_PROOF = /\bKeg release \S+/;
const EVIDENCE_MARKER = '\n\nEvidence: ';
const FINISHED: ReadonlySet<Stage> = new Set(['implemented_verified', 'waiting_for_release', 'live']);

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function waitsOnRelease(blocker: unknown): boolean {
  if (!isRecord(blocker)) return false;
  if (text(blocker['reason']).includes(APPROVAL_WAIT_MARKER)) return true;
  const resolution = blocker['resolution'];
  if (!isRecord(resolution)) return false;
  const action = text(resolution['action']);
  return action === AWAITING_RELEASE_ACTION || OPERATOR_RELEASE_ACTION.test(action);
}

/** The coordinator's `Evidence: {...}` (finalize.ts), when the result ends with one. */
function evidenceOf(result: string): Record<string, unknown> | undefined {
  const at = result.lastIndexOf(EVIDENCE_MARKER);
  if (at < 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(result.slice(at + EVIDENCE_MARKER.length));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** A done result that names a release and a passed health check: the release job's proof or a coordinator's evidence. */
export function provesHealthyRelease(result: unknown): boolean {
  const body = text(result);
  if (body === '') return false;
  const evidence = evidenceOf(body);
  if (evidence !== undefined) return text(evidence['release_id']).trim() !== '' && HEALTHY.test(text(evidence['health']));
  return KEG_RELEASE_PROOF.test(body) && /\bhealth watch passed\b/.test(body);
}

function stageOf(status: string, blocker: unknown, result: unknown): Stage | undefined {
  if (status === 'ready') return 'queued';
  if (status === 'in_progress') return 'active';
  if (status === 'blocked') return waitsOnRelease(blocker) ? 'waiting_for_release' : 'external';
  if (status === 'review') return 'external';
  if (status === 'done') return provesHealthyRelease(result) ? 'live' : 'implemented_verified';
  // Backlog, cancelled and the like are outside the flow.
  return undefined;
}

interface Position {
  status: string | undefined;
  blocker: unknown;
}

/** The stage after `event`, or `false` when the event moves nothing (a comment, a field edit). */
function stageAfter(position: Position, event: TaskEvent): Stage | undefined | false {
  if (CLAIM_KINDS.has(event.kind)) {
    position.status = 'in_progress';
    return 'active';
  }
  if (event.kind === 'release') {
    position.status = 'ready';
    return 'queued';
  }
  const set = statusSetBy(event);
  const hasBlocker = 'blocker' in event.data;
  if (set === undefined && !hasBlocker) return false;
  position.status = set ?? position.status;
  // Workbench keeps a blocker until an update replaces or clears it.
  if (hasBlocker) position.blocker = event.data['blocker'];
  return position.status === undefined ? false : stageOf(position.status, position.blocker, event.data['result']);
}

/** One ticket's events, oldest first. */
export function timelineOf(events: readonly TaskEvent[]): Timeline {
  const entries = new Map<Stage, number[]>();
  const position: Position = { status: undefined, blocker: undefined };
  let stage: Stage | undefined;
  let handedIn: number | undefined;
  for (const event of events) {
    const next = stageAfter(position, event);
    if (position.status === 'review') handedIn ??= event.at;
    if (next === false || next === stage) continue;
    stage = next;
    if (next !== undefined) entries.set(next, [...(entries.get(next) ?? []), event.at]);
  }
  return { stage, entries, handedIn };
}

function first(timeline: Timeline, stages: Iterable<Stage>, also?: number): number | undefined {
  let earliest = also;
  for (const stage of stages) {
    const at = timeline.entries.get(stage)?.[0];
    if (at !== undefined && (earliest === undefined || at < earliest)) earliest = at;
  }
  return earliest;
}

/** First done, waiting for release or handed in for review. */
function finishedAt(timeline: Timeline): number | undefined {
  return first(timeline, FINISHED, timeline.handedIn);
}

/** Seconds from first claim to first finished; undefined (unknown) when no claim is logged before it. */
export function implementationSeconds(timeline: Timeline): number | undefined {
  const claimed = first(timeline, ['active']);
  const finished = finishedAt(timeline);
  return claimed === undefined || finished === undefined || claimed > finished ? undefined : finished - claimed;
}

/** Seconds from the first wait for release to live; undefined (unknown) when the log shows no wait before it. */
export function releaseWaitSeconds(timeline: Timeline): number | undefined {
  const live = first(timeline, ['live']);
  const waited = first(timeline, ['waiting_for_release']);
  return live === undefined || waited === undefined || waited > live ? undefined : live - waited;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function measureOf(seconds: (number | undefined)[]): FlowMeasure {
  const known = seconds.filter((value): value is number => value !== undefined);
  const value = known.length === 0 ? UNKNOWN : rounded(median(known) / SECONDS_PER_HOUR, HOUR_DECIMALS);
  return { value, known: known.length, tickets: seconds.length };
}

function noCounts(): StageCounts {
  return { queued: 0, active: 0, implemented_verified: 0, waiting_for_release: 0, live: 0, external: 0 };
}

function inWindow(at: number | undefined, from: number, to: number): boolean {
  return at !== undefined && at >= from && at <= to;
}

/** Each stage the ticket entered in the window, once however often it re-entered. */
function enteredStages(timeline: Timeline, from: number, to: number): Stage[] {
  return [...timeline.entries].filter(([, times]) => times.some((at) => inWindow(at, from, to))).map(([stage]) => stage);
}

function windowOf(timelines: readonly Timeline[], days: number, nowSeconds: number): FlowWindow {
  const from = nowSeconds - days * DAY_SECONDS;
  const entered = noCounts();
  for (const timeline of timelines) {
    for (const stage of enteredStages(timeline, from, nowSeconds)) entered[stage] += 1;
  }
  const finished = timelines.filter((timeline) => inWindow(finishedAt(timeline), from, nowSeconds));
  const live = timelines.filter((timeline) => inWindow(first(timeline, ['live']), from, nowSeconds));
  return {
    days,
    from: new Date(from * MS_PER_SECOND).toISOString(),
    to: new Date(nowSeconds * MS_PER_SECOND).toISOString(),
    entered,
    implementation_hours: measureOf(finished.map(implementationSeconds)),
    release_wait_hours: measureOf(live.map(releaseWaitSeconds)),
  };
}

/** The flow over every ticket in the log but `skip` (done tickets that are not changes, as the scoreboard skips them). */
export function flowOf(events: readonly TaskEvent[], skip: ReadonlySet<string>, now: Date): Flow {
  const byTicket = new Map<string, TaskEvent[]>();
  for (const event of [...events].sort((a, b) => a.id - b.id)) {
    if (skip.has(event.taskId)) continue;
    byTicket.set(event.taskId, [...(byTicket.get(event.taskId) ?? []), event]);
  }
  const nowSeconds = Math.floor(now.getTime() / MS_PER_SECOND);
  const timelines = [...byTicket.values()].map(timelineOf);
  const counts = noCounts();
  for (const timeline of timelines) if (timeline.stage !== undefined) counts[timeline.stage] += 1;
  return { now: counts, windows: WINDOW_DAYS.map((days) => windowOf(timelines, days, nowSeconds)) };
}

// ---- the briefing lines ----------------------------------------------------------------------------------------

const STAGE_WORDS: Record<Stage, [one: string, many: string]> = {
  queued: ['queued', 'queued'],
  active: ['active', 'active'],
  implemented_verified: ['implemented and verified (no release on record)', 'implemented and verified (no release on record)'],
  waiting_for_release: ['waiting for release', 'waiting for release'],
  live: ['live', 'live'],
  external: ['outside wait', 'outside waits'],
};
/** Stages a ticket sits in; done ones are counted per window instead. */
const OPEN_STAGES: readonly Stage[] = ['queued', 'active', 'waiting_for_release', 'external'];

function countsLine(counts: StageCounts, stages: readonly Stage[]): string {
  return stages.map((stage) => `${counts[stage]} ${STAGE_WORDS[stage][counts[stage] === 1 ? 0 : 1]}`).join(', ');
}

function measureLine(name: string, measure: FlowMeasure): string {
  const value = measure.value === UNKNOWN ? 'unknown' : `${measure.value} h`;
  return `median ${name} ${value} (${measure.known} of ${measure.tickets} known)`;
}

/** The briefing's section: counts now, then per window what entered each stage and the median waits. */
export function flowLines(flow: Flow): string[] {
  const outside = '(blocked on Kevin, someone else or another ticket, or in his review)';
  return [
    'Where work waits:',
    `- Now: ${countsLine(flow.now, OPEN_STAGES)} ${outside}.`,
    ...flow.windows.map((window) => `- Last ${window.days} days, tickets that reached each stage: ${countsLine(window.entered, STAGES)}; `
      + `${measureLine('implementation (claim to finished)', window.implementation_hours)}, `
      + `${measureLine('release wait (waiting for release to live)', window.release_wait_hours)}.`),
  ];
}
