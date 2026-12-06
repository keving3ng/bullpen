import type { DatabaseSync } from 'node:sqlite';
import { KEG_MINTER_NAME } from '../clients/keg.js';
import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';
import { parkedSelfDeploys } from '../coordinator/awaiting-deploy.js';
import { flattenDirectiveText } from '../directive-notice.js';
import { holdUntilText } from '../holds.js';
import { KEG_MINTER_TOKEN_VAULT_PATH } from '../keg-token-presence.js';
import { pendingAskQuestions } from '../leon/agent.js';
import { askNoticeRef, MAX_BRIEF_DECISIONS, openTicketAsks, sameBlocker } from '../leon/ticket-decisions.js';
import type { TicketAsk } from '../leon/ticket-decisions.js';
import type { TicketState } from '../clients/workbench.js';
import { askButtons } from './ask-buttons.js';
import { localParts } from '../scheduler/schedule.js';
import type { JobRunner } from '../scheduler/scheduler.js';
import { appendEvent } from '../store/events.js';
import { listActiveHolds } from '../store/holds.js';
import type { Redactor } from '../store/redact.js';
import { blockedQuestionsSince, latestStuckCount, triageTotalsSince } from '../triage/events.js';
import { overflowSpentSince } from '../usage/overflow.js';
import { latestReadings, readingsFromRateLimitInfo } from '../usage/readings.js';
import type { WindowReading } from '../usage/readings.js';
import type { Notice, Notifier } from './notifier.js';
import { SELF_DEPLOY_WINDOW_MS, selfDeployBriefLines } from './self-deploy-lines.js';
import { triageButtons } from './triage-buttons.js';
import { tessAsksLine, triageBriefLines } from './triage-lines.js';

/** Untrusted reasons (coordinator or Workbench text) are shown on one line, at most this long. */
export const MAX_REASON_LENGTH = 80;
/** Held notices were composed by code, so they get a longer cap. */
const MAX_HELD_LINE_LENGTH = 160;
/** Blocked tickets named per project in the brief; the rest are counted. */
const MAX_BLOCKED_PER_PROJECT = 3;
const TOP_BLOCKED_REASONS = 3;
const FIRST_BRIEF_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const FIRST_DIGEST_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const PERCENT = 100;
const MS_PER_SECOND = 1_000;
const SEPARATOR = ' · ';
const ELLIPSIS = '…';
const UNKNOWN_PROJECT = 'unknown';
const NO_REASON = 'no reason given';
const BRIEF_ACTOR = 'bullpen';

export interface BriefInput {
  db: DatabaseSync;
  since: Date;
  now: Date;
  tz: string;
  readings: WindowReading[];
  /** Ready tickets across projects; undefined when Workbench could not be asked (the Queue count is omitted). */
  readyCount: number | undefined;
  held: Notice[];
  openQuestions: number;
  /** Keg services whose token is not in the vault; their projects are skipped. */
  missingKegTokens: string[];
  /** Keg's self-deploys of the last 24 h; undefined when Keg could not be asked (no lines). */
  selfDeploys?: KegSelfDeployRow[];
}

export interface DigestInput {
  db: DatabaseSync;
  since: Date;
  now: Date;
  tz: string;
  readings: WindowReading[];
  readyCount: number | undefined;
  overflowUsd: number;
  auditLine?: string;
}

interface BlockedItem {
  ticket: string;
  reason: string;
}

interface ProjectStats {
  done: number;
  blocked: BlockedItem[];
  stuck: string[];
}

interface WindowStats {
  ran: boolean;
  done: number;
  blocked: number;
  stuck: number;
  projects: Map<string, ProjectStats>;
  blockedReasons: string[];
  usageReadings: WindowReading[];
}

interface EventRow {
  ts: string;
  kind: string;
  project: string | null;
  ticket: string | null;
  payload: string;
}

/** One line, quotes turned single, capped. */
function flatten(text: string, max: number): string {
  const flat = flattenDirectiveText(text);
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - ELLIPSIS.length)}${ELLIPSIS}`;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}

function clockTime(at: Date, tz: string): string {
  const parts = localParts(at, tz);
  return `${twoDigits(parts.hour)}:${twoDigits(parts.minute)}`;
}

/** "Sat 08:00" in the configured zone. */
function dayTime(at: Date, tz: string): string {
  const weekday = localParts(at, tz).weekday;
  return `${weekday.charAt(0).toUpperCase()}${weekday.slice(1)} ${clockTime(at, tz)}`;
}

function percent(utilization: number): number {
  return Math.round(utilization * PERCENT);
}

function payloadOf(row: EventRow): Record<string, unknown> {
  const parsed: unknown = JSON.parse(row.payload);
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

function projectStats(stats: WindowStats, project: string): ProjectStats {
  const existing = stats.projects.get(project);
  if (existing !== undefined) return existing;
  const created: ProjectStats = { done: 0, blocked: [], stuck: [] };
  stats.projects.set(project, created);
  return created;
}

function reasonOf(payload: Record<string, unknown>): string {
  const reason = payload['reason'];
  return flatten(typeof reason === 'string' && reason.trim() !== '' ? reason : NO_REASON, MAX_REASON_LENGTH);
}

/** A blocked or stuck event, listed only when it is still its ticket's latest state in the window. */
interface PendingState {
  kind: 'blocked' | 'stuck';
  project: string;
  ticket: string;
  reason: string;
}

/** Events naming no ticket cannot supersede each other, so each keeps its own key. */
function stateKey(row: EventRow, index: number): string {
  return row.ticket === null ? `#${index}` : JSON.stringify([row.project ?? '', row.ticket]);
}

function addDone(stats: WindowStats, project: string): void {
  stats.done += 1;
  projectStats(stats, project).done += 1;
}

function addPending(stats: WindowStats, state: PendingState): void {
  const project = projectStats(stats, state.project);
  if (state.kind === 'blocked') {
    stats.blocked += 1;
    stats.blockedReasons.push(state.reason);
    project.blocked.push({ ticket: state.ticket, reason: state.reason });
  } else {
    stats.stuck += 1;
    project.stuck.push(state.ticket);
  }
}

/**
 * Every done event counts (a ticket done in two runs is two done). A blocked or stuck event counts only
 * while it is its ticket's latest done/blocked/stuck event in the window: a ticket that parked (blocked)
 * and later finished done is done only, and a ticket blocked twice is listed once with its newest reason.
 */
function gatherStats(db: DatabaseSync, since: Date, now: Date): WindowStats {
  const stats: WindowStats = { ran: false, done: 0, blocked: 0, stuck: 0, projects: new Map(), blockedReasons: [], usageReadings: [] };
  const rows = db
    .prepare(
      "SELECT ts, kind, project, ticket, payload FROM events WHERE ts > ? AND ts <= ? AND kind IN ('run_start', 'done', 'blocked', 'stuck', 'usage') ORDER BY id",
    )
    .all(since.toISOString(), now.toISOString()) as unknown as EventRow[];
  const pending = new Map<string, PendingState>();
  rows.forEach((row, index) => {
    if (row.kind === 'run_start') stats.ran = true;
    if (row.kind === 'usage') stats.usageReadings.push(...readingsFromRateLimitInfo(payloadOf(row), 'coordinator', row.ts));
    const project = flatten(row.project ?? UNKNOWN_PROJECT, MAX_REASON_LENGTH);
    const key = stateKey(row, index);
    if (row.kind === 'done') {
      pending.delete(key);
      addDone(stats, project);
    }
    if (row.kind === 'blocked' || row.kind === 'stuck') {
      // Re-inserted so the map keeps the order in which tickets last changed state.
      pending.delete(key);
      const ticket = flatten(row.ticket ?? UNKNOWN_PROJECT, MAX_REASON_LENGTH);
      pending.set(key, { kind: row.kind, project, ticket, reason: row.kind === 'blocked' ? reasonOf(payloadOf(row)) : '' });
    }
  });
  for (const state of pending.values()) addPending(stats, state);
  return stats;
}

function readingFor(readings: WindowReading[], window: WindowReading['window']): WindowReading | undefined {
  return readings.find((reading) => reading.window === window);
}

function fiveHourText(reading: WindowReading, tz: string): string {
  const resets = reading.resetsAt === undefined ? '' : ` (resets ${clockTime(new Date(reading.resetsAt * MS_PER_SECOND), tz)})`;
  return `5h ${percent(reading.utilization)}%${resets}`;
}

function usageLine(readings: WindowReading[], tz: string): string | undefined {
  const fiveHour = readingFor(readings, 'five_hour');
  const week = readingFor(readings, 'seven_day');
  const parts: string[] = [];
  if (fiveHour !== undefined) parts.push(fiveHourText(fiveHour, tz));
  if (week !== undefined) parts.push(`week ${percent(week.utilization)}%`);
  return parts.length === 0 ? undefined : `Usage: ${parts.join(SEPARATOR)}`;
}

function queueLine(readyCount: number | undefined, openQuestions: number): string | undefined {
  const parts: string[] = [];
  if (readyCount !== undefined) parts.push(`${readyCount} Ready`);
  if (openQuestions > 0) parts.push(`Questions waiting: ${openQuestions}`);
  return parts.length === 0 ? undefined : `Queue: ${parts.join(SEPARATOR)}`;
}

function heldLines(held: Notice[]): string[] {
  if (held.length === 0) return [];
  return ['Held exceptions:', ...held.map((notice) => `- ${flatten(notice.text, MAX_HELD_LINE_LENGTH)}`)];
}

/** Kevin's holds in force at brief time; no lines when there are none. */
function holdLines(input: BriefInput): string[] {
  const holds = listActiveHolds(input.db, input.now);
  if (holds.length === 0) return [];
  const lines = holds.map((hold) => `- ${hold.ticket} ${holdUntilText(hold, input.tz)}: ${flatten(hold.reason, MAX_REASON_LENGTH)}`);
  return ['On hold:', ...lines];
}

function briefProjectLine(project: string, stats: ProjectStats): string {
  const parts: string[] = [];
  if (stats.done > 0) parts.push(`${stats.done} done`);
  for (const item of stats.blocked.slice(0, MAX_BLOCKED_PER_PROJECT)) parts.push(`${item.ticket} blocked: ${item.reason}`);
  const unlisted = stats.blocked.length - MAX_BLOCKED_PER_PROJECT;
  if (unlisted > 0) parts.push(`${unlisted} more blocked`);
  for (const ticket of stats.stuck) parts.push(`${ticket} stuck`);
  return `${project}: ${parts.join('; ')}`;
}

function missingTokenLines(services: string[]): string[] {
  if (services.length === 0) return [];
  const named = services.map((service) => flatten(service, MAX_REASON_LENGTH)).join(', ');
  return [`Skipped (no Keg token): ${named} — needs ${KEG_MINTER_TOKEN_VAULT_PATH} and deployers ${JSON.stringify([KEG_MINTER_NAME])} in Keg`];
}

const MS_PER_HOUR = 60 * 60 * 1000;
/** Enough of a self_deploy_id to find it in keg-stamper. */
const SHORT_ID_LENGTH = 8;

/** One line per self-deploy whose ticket waits for Kevin's keg-stamper tap. */
function parkedSelfDeployLines(input: BriefInput): string[] {
  return parkedSelfDeploys(input.db).map((parked) => {
    const hours = Math.max(0, Math.floor((input.now.getTime() - Date.parse(parked.parkedAt)) / MS_PER_HOUR));
    return `Waiting for your keg-stamper tap: ${flatten(parked.ticket, MAX_REASON_LENGTH)} (self-deploy ${parked.selfDeployId.slice(0, SHORT_ID_LENGTH)}, ${hours} h)`;
  });
}

function compact(lines: Array<string | undefined>): string[] {
  return lines.filter((line): line is string => line !== undefined);
}

/** What Tess did since the previous brief; no lines when she did nothing. */
function triageLines(input: BriefInput): string[] {
  const totals = triageTotalsSince(input.db, input.since, input.now);
  return triageBriefLines(totals, blockedQuestionsSince(input.db, input.since, input.now), latestStuckCount(input.db, input.now));
}

function emptyBrief(input: BriefInput): string {
  const queue = input.readyCount === undefined ? '' : ` Queue: ${input.readyCount} Ready.`;
  const head = `Morning brief: nothing ran since ${dayTime(input.since, input.tz)}.${queue}`;
  const questions = input.openQuestions > 0 ? [`Questions waiting: ${input.openQuestions}`] : [];
  return [head, ...triageLines(input), ...questions, ...holdLines(input), ...selfDeployBriefLines(input.selfDeploys ?? []), ...parkedSelfDeployLines(input), ...missingTokenLines(input.missingKegTokens), ...heldLines(input.held)].join('\n');
}

/** The morning brief, built from the event log in code (no model call). */
export function buildBrief(input: BriefInput): string {
  const stats = gatherStats(input.db, input.since, input.now);
  if (!stats.ran && stats.done + stats.blocked + stats.stuck === 0) return emptyBrief(input);
  const projectLines = [...stats.projects.entries()].map(([project, projectData]) => briefProjectLine(project, projectData));
  return compact([
    `Morning brief (since ${dayTime(input.since, input.tz)})`,
    `Done ${stats.done}${SEPARATOR}Blocked ${stats.blocked}${SEPARATOR}Stuck ${stats.stuck}`,
    ...projectLines,
    ...triageLines(input),
    usageLine(input.readings, input.tz),
    queueLine(input.readyCount, input.openQuestions),
    ...holdLines(input),
    ...selfDeployBriefLines(input.selfDeploys ?? []),
    ...parkedSelfDeployLines(input),
    ...missingTokenLines(input.missingKegTokens),
    ...heldLines(input.held),
  ]).join('\n');
}

function topBlockedReasons(reasons: string[]): string[] {
  const counts = new Map<string, number>();
  for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  return ranked.slice(0, TOP_BLOCKED_REASONS).map(([reason, count]) => `- ${reason} (x${count})`);
}

function digestProjectLine(project: string, stats: ProjectStats): string {
  return `${project}: ${stats.done} done, ${stats.blocked.length} blocked, ${stats.stuck.length} stuck`;
}

function peakUtilization(readings: WindowReading[], window: WindowReading['window']): number | undefined {
  const values = readings.filter((reading) => reading.window === window).map((reading) => reading.utilization);
  return values.length === 0 ? undefined : Math.max(...values);
}

function peakLine(readings: WindowReading[]): string | undefined {
  const fiveHour = peakUtilization(readings, 'five_hour');
  const week = peakUtilization(readings, 'seven_day');
  const parts: string[] = [];
  if (fiveHour !== undefined) parts.push(`5h ${percent(fiveHour)}%`);
  if (week !== undefined) parts.push(`week ${percent(week)}%`);
  return parts.length === 0 ? undefined : `Peak usage: ${parts.join(SEPARATOR)}`;
}

function rulesFired(db: DatabaseSync, since: Date, now: Date): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM notices WHERE kind = 'rule_fired' AND ts > ? AND ts <= ?")
    .get(since.toISOString(), now.toISOString());
  return Number(row?.['n'] ?? 0);
}

function digestQueueLine(readyCount: number | undefined): string | undefined {
  return readyCount === undefined ? undefined : `Queue: ${readyCount} Ready`;
}

/** The weekly digest, built from the event log in code (no model call). */
export function buildDigest(input: DigestInput): string {
  const stats = gatherStats(input.db, input.since, input.now);
  const projectLines = [...stats.projects.entries()].map(([project, projectData]) => digestProjectLine(project, projectData));
  const topBlocked = topBlockedReasons(stats.blockedReasons);
  const auditLine = input.auditLine === undefined ? undefined : flatten(input.auditLine, MAX_HELD_LINE_LENGTH);
  return compact([
    `Weekly digest (since ${dayTime(input.since, input.tz)})`,
    `Done ${stats.done}${SEPARATOR}Blocked ${stats.blocked}${SEPARATOR}Stuck ${stats.stuck}`,
    ...projectLines,
    ...(topBlocked.length === 0 ? [] : ['Top blocked reasons:', ...topBlocked]),
    peakLine([...stats.usageReadings, ...input.readings]),
    `Overflow spend: $${input.overflowUsd.toFixed(2)}`,
    `Standing rules fired: ${rulesFired(input.db, input.since, input.now)}`,
    digestQueueLine(input.readyCount),
    auditLine,
  ]).join('\n');
}

export interface BriefRunnerDeps {
  db: DatabaseSync;
  redactor: Redactor;
  notifier: Pick<Notifier, 'notify' | 'takeHeld'>;
  tz: string;
  now: () => Date;
  /** Ready tickets across projects (Workbench). A failure only omits the Queue count. */
  readyCount: () => Promise<number>;
  /** Keg services whose token is missing from the vault. A failure only omits the Skipped line. */
  missingKegTokens: () => Promise<string[]>;
  /** The latest weekly audit summary, when there is one. */
  auditLine?: () => string | undefined;
  /** Keg's bullpen self-deploys since an ISO time. A failure only omits the Self-deploys lines; none: never listed. */
  selfDeploys?: (sinceIso: string) => Promise<KegSelfDeployRow[]>;
  /** BULLPEN-66: reads a ticket and its blocker, so a decision whose ticket is no longer blocked on it is not resent. Absent: all are sent. */
  ticketState?: (id: string) => Promise<TicketState>;
}

function previousFire(lastFireAt: string | undefined, now: Date, fallbackMs: number): Date {
  return lastFireAt === undefined ? new Date(now.getTime() - fallbackMs) : new Date(lastFireAt);
}

async function readyCountOrUndefined(deps: BriefRunnerDeps): Promise<number | undefined> {
  try {
    return await deps.readyCount();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: BRIEF_ACTOR, kind: 'error', payload: { stage: 'brief_ready_count', message } });
    return undefined;
  }
}

async function missingKegTokensOrEmpty(deps: BriefRunnerDeps): Promise<string[]> {
  try {
    return await deps.missingKegTokens();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: BRIEF_ACTOR, kind: 'error', payload: { stage: 'brief_keg_tokens', message } });
    return [];
  }
}

async function selfDeploysOrUndefined(deps: BriefRunnerDeps, now: Date): Promise<KegSelfDeployRow[] | undefined> {
  if (deps.selfDeploys === undefined) return undefined;
  try {
    return await deps.selfDeploys(new Date(now.getTime() - SELF_DEPLOY_WINDOW_MS).toISOString());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: BRIEF_ACTOR, kind: 'error', payload: { stage: 'brief_self_deploys', message } });
    return undefined;
  }
}

function logSendFailure(deps: BriefRunnerDeps, stage: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  appendEvent(deps.db, deps.redactor, { actor: BRIEF_ACTOR, kind: 'error', payload: { stage, message } });
}

/**
 * After the brief: one message per Tess question in the window, with a tap button per option. One message
 * each, because a tap removes every button of its message. A failed send is logged; the brief stands.
 */
async function sendTriageQuestions(deps: BriefRunnerDeps, since: Date, now: Date): Promise<void> {
  for (const question of blockedQuestionsSince(deps.db, since, now)) {
    try {
      await deps.notifier.notify({ kind: 'approval_request', text: tessAsksLine(question), buttons: triageButtons(question) });
    } catch (error) {
      logSendFailure(deps, 'brief_triage_question_send', error);
    }
  }
}

/** False when the ticket is no longer blocked on what the question asked about; true when it is, or cannot be read. */
async function stillWaiting(deps: BriefRunnerDeps, ask: TicketAsk): Promise<boolean> {
  if (deps.ticketState === undefined) return true;
  try {
    const state = await deps.ticketState(ask.ticket);
    return state.ticket.status === 'blocked' && sameBlocker(state, ask.blockerReason, deps.redactor);
  } catch (error) {
    logSendFailure(deps, 'brief_decision_ticket', error);
    return true;
  }
}

/**
 * BULLPEN-66: the morning digest of open decisions. After the brief, one message per open ticket question
 * (unanswered, the latest per ticket, at most MAX_BRIEF_DECISIONS), with its original ask buttons, so a tap
 * unblocks the ticket in code. Questions Leon deferred to the brief go out here for the first time.
 */
async function sendTicketDecisions(deps: BriefRunnerDeps, now: Date): Promise<void> {
  let sent = 0;
  for (const ask of openTicketAsks(deps.db, now)) {
    if (sent >= MAX_BRIEF_DECISIONS) return;
    if (!(await stillWaiting(deps, ask))) continue;
    sent += 1;
    const text = `Decision waiting: ${ask.question}`;
    // The ref records the delivery: a deferred question counts as seen by Kevin from here (ticket-decisions.ts).
    const ref = askNoticeRef(ask.eventId);
    const notice: Notice = ask.options.length === 0 ? { kind: 'question', text, ref } : { kind: 'question', text, ref, buttons: askButtons(ask.eventId, ask.options) };
    try {
      await deps.notifier.notify(notice);
    } catch (error) {
      logSendFailure(deps, 'brief_decision_send', error);
    }
  }
}

/** Job runner for the `brief` kind. Held notices are cleared only after the brief was sent. */
export function createBriefRunner(deps: BriefRunnerDeps): JobRunner {
  return async (job) => {
    const now = deps.now();
    const since = previousFire(job.lastFireAt, now, FIRST_BRIEF_LOOKBACK_MS);
    // Asked before the held notices are taken, so a slow Keg never delays a brief that already holds them.
    const selfDeploys = await selfDeploysOrUndefined(deps, now);
    const held = deps.notifier.takeHeld();
    const text = buildBrief({
      db: deps.db,
      since,
      now,
      tz: deps.tz,
      readings: latestReadings(deps.db, now),
      readyCount: await readyCountOrUndefined(deps),
      held: held.notices,
      openQuestions: pendingAskQuestions(deps.db).length,
      missingKegTokens: await missingKegTokensOrEmpty(deps),
      ...(selfDeploys === undefined ? {} : { selfDeploys }),
    });
    try {
      await deps.notifier.notify({ kind: 'brief', text });
    } catch (error) {
      logSendFailure(deps, 'brief_send', error);
      return 'error';
    }
    held.clear();
    await sendTriageQuestions(deps, since, now);
    await sendTicketDecisions(deps, now);
    return 'ok';
  };
}

/** Job runner for the `digest` kind. */
export function createDigestRunner(deps: BriefRunnerDeps): JobRunner {
  return async (job) => {
    const now = deps.now();
    const since = previousFire(job.lastFireAt, now, FIRST_DIGEST_LOOKBACK_MS);
    const text = buildDigest({
      db: deps.db,
      since,
      now,
      tz: deps.tz,
      readings: latestReadings(deps.db, now),
      readyCount: await readyCountOrUndefined(deps),
      overflowUsd: overflowSpentSince(deps.db, since, now),
      ...(deps.auditLine === undefined ? {} : { auditLine: deps.auditLine() }),
    });
    try {
      await deps.notifier.notify({ kind: 'digest', text });
    } catch (error) {
      logSendFailure(deps, 'digest_send', error);
      return 'error';
    }
    return 'ok';
  };
}
