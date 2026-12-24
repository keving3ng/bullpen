import type { DatabaseSync } from 'node:sqlite';
import { KEG_MINTER_NAME } from '../clients/keg.js';
import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';
import { parkedSelfDeploys } from '../coordinator/awaiting-deploy.js';
import type { ParkedSelfDeploy } from '../coordinator/awaiting-deploy.js';
import { flattenDirectiveText } from '../directive-notice.js';
import { pendingGeneralAskCount } from '../leon/agent.js';
import { askNoticeRef, MAX_BRIEF_DECISIONS, openTicketAsks, sameBlocker } from '../leon/ticket-decisions.js';
import type { TicketAsk } from '../leon/ticket-decisions.js';
import { recommendedLabels } from '../leon/recommended-option.js';
import { dailyBrief, singleQuestion } from './kevin-format.js';
import type { TicketState } from '../clients/workbench.js';
import { askButtons } from './ask-buttons.js';
import { logCounts, LOG_VIEW_MS, QUEUE_LOG_DATA, queueView } from './decision-queue.js';
import { localParts } from '../scheduler/schedule.js';
import type { JobRunner } from '../scheduler/scheduler.js';
import type { Job } from '../store/jobs.js';
import { appendEvent } from '../store/events.js';
import { listActiveHolds } from '../store/holds.js';
import type { Redactor } from '../store/redact.js';
import { blockedQuestionsSince, latestStuckCount } from '../triage/events.js';
import type { BlockedQuestion } from '../triage/events.js';
import { latestQuestionPerTicket, QUESTION_SHOWN_KIND, questionAlreadyShown, questionKey } from './triage-question-dedupe.js';
import { overflowSpentSince } from '../usage/overflow.js';
import { mutedPushCounts } from '../store/push-mutes.js';
import { latestReadings, readingsFromRateLimitInfo } from '../usage/readings.js';
import { withDailyPace } from '../usage/daily-pace.js';
import type { WindowReading } from '../usage/readings.js';
import { isSprintNow } from '../usage/live-limits.js';
import { isWeeklyPaceTight, weeklyPaceLine } from '../usage/weekly-pace.js';
import type { Notice, NoticeButton, Notifier, NotifyResult, TicketHeading } from './notifier.js';
import { latestReport, recordReport } from '../store/report-details.js';
import type { ReportKind } from '../store/report-details.js';
import { ticketSummary } from '../store/ticket-summaries.js';
import { namedList, plainBlocker, STUCK_BLOCKER, tickets, workName } from './plain-words.js';
import type { PlainBlocker } from './plain-words.js';
import { SELF_DEPLOY_WINDOW_MS, selfDeployTroubleLine } from './self-deploy-lines.js';
import { APPROVAL_WINDOW_MS, approvalRate, approvalRateLine, recordSelfDeploys } from '../release/approval-rate.js';
import { sentDecision } from './decision-links.js';
import type { SentDecision } from './decision-links.js';
import { triageButtons, triageNoticeRef } from './triage-buttons.js';
import { STALE_WAIT_DAYS } from '../stale-waits.js';
import { flowLines } from '../history/flow.js';
import type { Flow } from '../history/flow.js';
import type { StaleWaitGroup } from '../stale-waits.js';
import { isWithdrawnButton } from './withdrawn-buttons.js';

/**
 * BULLPEN-169: what Kevin gets each morning and Sunday is the big picture only: a few plain sentences on what
 * finished and what is stuck or broke, then each thing only he can do on its own line (buildBrief, buildDigest).
 * A quiet day is one line. No ticket lists, no usage tables, no holds restated every day.
 *
 * The full detail (BULLPEN-50's report: what needs Kevin, then what got done per project, then what is stuck,
 * then anything else worth knowing; briefDetail, digestDetail) is stored with the sent summary
 * (store/report-details.ts) and given only when Kevin asks Leon for it (report_details). Ticket codes appear only
 * next to an action Kevin must take; raw blocker and coordinator text is never shown (plain-words.ts sorts it
 * into a phrase).
 */

/** Ids, project names and code-composed notices are shown on one line, at most this long. */
export const MAX_REASON_LENGTH = 80;
/** The digest's audit line was composed by code, so it gets a longer cap. */
const MAX_AUDIT_LINE_LENGTH = 160;
/** Projects named in the done section; the rest are counted. */
const MAX_DONE_PROJECTS = 5;
/** Stuck groups (project + kind of blocker) named; the rest are counted. */
const MAX_STUCK_GROUPS = 4;
/** Usage is mentioned only at or above these levels. */
const HIGH_FIVE_HOUR = 0.9;
const HIGH_WEEK = 0.8;
/** Titles looked up in Workbench per brief, for tickets whose events carry none. */
export const MAX_TITLE_LOOKUPS = 20;
const FIRST_BRIEF_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const FIRST_DIGEST_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * A ticket blocked on Kevin stays in "needs you" until a later event supersedes it (a run start, a done, a
 * new block) or the runner reads that it is no longer blocked, however long ago it blocked: up to this far back.
 */
const KEVIN_BLOCK_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const MS_PER_HOUR = 60 * 60 * 1000;
const PERCENT = 100;
const MS_PER_SECOND = 1_000;
const UNKNOWN_PROJECT = 'unknown';
const NO_TICKET_PREFIX = '#';
const BRIEF_ACTOR = 'bullpen';

export interface BriefInput {
  /** Tess's questions that go out behind the brief; counted from the event log when absent. */
  triageQuestions?: number;
  db: DatabaseSync;
  since: Date;
  now: Date;
  tz: string;
  readings: WindowReading[];
  /** Ready tickets across projects; undefined when Workbench could not be asked. Mentioned only on a day nothing ran. */
  readyCount: number | undefined;
  held: Notice[];
  /** Leon's open questions that are not ticket decisions. */
  openQuestions: number;
  /** Keg services whose token is not in the vault; their projects are skipped. */
  missingKegTokens: string[];
  /** Keg's self-deploys of the last 24 h; undefined when Keg could not be asked (no line). */
  selfDeploys?: KegSelfDeployRow[];
  /** BULLPEN-130: the daily "Learned / changed" line (last audit and ticket retros); omitted when there is none. */
  learnedLine?: string;
  staleWaits?: StaleWaitGroup[];
  /** BULLPEN-159: the backup-billing line (API credit and OpenRouter switches and this month's spend). */
  failoverLine?: string;
  /** Ticket decisions sent right after the brief (BULLPEN-66). */
  decisionPlaces?: readonly DecisionPlace[];
  /** Open ticket decisions beyond the ones sent (over the cap); counted in the same line. */
  moreDecisions?: number;
  sentDecisions?: readonly SentDecision[];
  /** Tickets blocked on Kevin that the runner read as no longer blocked in Workbench. */
  resolved?: ReadonlySet<string>;
  /** Ticket titles by id, for tickets whose events carry none (looked up in Workbench by the runner). */
  titles?: ReadonlyMap<string, string>;
  /** BULLPEN-267: where work waits (the shipped history's flow); absent before the history is built. */
  flow?: Flow;
}

export interface DigestInput {
  db: DatabaseSync;
  since: Date;
  now: Date;
  tz: string;
  readings: WindowReading[];
  overflowUsd: number;
  auditLine?: string;
  /** BULLPEN-145: one line on the models and fast mode, only with BULLPEN_RUNTIME_SETTINGS=on. */
  runtimeLine?: string;
  /** BULLPEN-203: the capability check's coverage and predicted-versus-actual line (weeklyCapabilityLine); absent: none. */
  capabilityLine?: string;
  /** BULLPEN-201: how many releases needed Kevin's approval over 30 days (approvalRateLine); absent when unknown. */
  approvalLine?: string;
  titles?: ReadonlyMap<string, string>;
  resolved?: ReadonlySet<string>;
  flow?: Flow;
}

interface BlockedItem {
  ticket: string;
  blocker: PlainBlocker;
}

interface ProjectStats {
  /** Tickets done in the window, each once, in the order they were first done. */
  done: string[];
  blocked: BlockedItem[];
}

interface WindowStats {
  ran: boolean;
  projects: Map<string, ProjectStats>;
  usageReadings: WindowReading[];
  /** Titles carried by the window's own events (newest wins). */
  titles: Map<string, string>;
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
  return flattenDirectiveText(text, max);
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

function stringField(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function projectStats(stats: WindowStats, project: string): ProjectStats {
  const existing = stats.projects.get(project);
  if (existing !== undefined) return existing;
  const created: ProjectStats = { done: [], blocked: [] };
  stats.projects.set(project, created);
  return created;
}

/** A blocked or stuck event, listed only when it is still its ticket's latest state in the window. */
interface PendingState {
  project: string;
  ticket: string;
  blocker: PlainBlocker;
}

/** Events naming no ticket cannot supersede each other, so each keeps its own key. */
function stateKey(row: EventRow, index: number): string {
  return row.ticket === null ? `#${index}` : JSON.stringify([row.project ?? '', row.ticket]);
}

function blockerOf(row: EventRow, payload: Record<string, unknown>): PlainBlocker {
  if (row.kind === 'stuck') return STUCK_BLOCKER;
  return plainBlocker(stringField(payload, 'reason') ?? '', stringField(payload, 'cause'));
}

/**
 * Each ticket done in the window is listed once, however many runs finished it. A blocked or stuck event
 * counts only while it is its ticket's latest done/blocked/stuck event in the window: a ticket that parked
 * (blocked) and later finished done is done only, and a ticket blocked twice is listed once, by its newest reason.
 */
function gatherStats(db: DatabaseSync, since: Date, now: Date): WindowStats {
  const stats: WindowStats = { ran: false, projects: new Map(), usageReadings: [], titles: new Map() };
  const rows = db
    .prepare(
      "SELECT ts, kind, project, ticket, payload FROM events WHERE ts > ? AND ts <= ? AND kind IN ('run_start', 'done', 'blocked', 'stuck', 'usage') ORDER BY id",
    )
    .all(since.toISOString(), now.toISOString()) as unknown as EventRow[];
  const pending = new Map<string, PendingState>();
  rows.forEach((row, index) => {
    if (row.kind === 'run_start') stats.ran = true;
    const payload = payloadOf(row);
    if (row.kind === 'usage') stats.usageReadings.push(...readingsFromRateLimitInfo(payload, 'coordinator', row.ts));
    const project = flatten(row.project ?? UNKNOWN_PROJECT, MAX_REASON_LENGTH);
    // An event naming no ticket stays its own item (`#<index>`): never merged with another, never looked up.
    const ticket = row.ticket === null ? `${NO_TICKET_PREFIX}${index}` : flatten(row.ticket, MAX_REASON_LENGTH);
    const title = stringField(payload, 'title');
    if (title !== undefined && row.ticket !== null) stats.titles.set(ticket, title);
    const key = stateKey(row, index);
    // A new run supersedes the ticket's earlier block: it is being worked on again.
    if (row.kind === 'run_start') pending.delete(key);
    if (row.kind === 'done') {
      pending.delete(key);
      const done = projectStats(stats, project).done;
      if (!done.includes(ticket)) done.push(ticket);
    }
    if (row.kind === 'blocked' || row.kind === 'stuck') {
      // Re-inserted so the map keeps the order in which tickets last changed state.
      pending.delete(key);
      pending.set(key, { project, ticket, blocker: blockerOf(row, payload) });
    }
  });
  for (const state of pending.values()) projectStats(stats, state.project).blocked.push({ ticket: state.ticket, blocker: state.blocker });
  return stats;
}

/**
 * Looks a ticket's title up: the window's events first, then the runner's Workbench lookups, then (BULLPEN-80) what
 * the ticket's stored plain summary says it does.
 */
type TitleOf = (ticket: string) => string | undefined;

function titleSource(db: DatabaseSync, stats: readonly WindowStats[], extra: ReadonlyMap<string, string> | undefined): TitleOf {
  return (ticket) => {
    const title = stats.map((one) => one.titles.get(ticket)).find((found) => found !== undefined) ?? extra?.get(ticket) ?? ticketSummary(db, ticket)?.what;
    return title === undefined ? undefined : workName(title);
  };
}

/**
 * "fix login": BULLPEN-80, no ticket code even where Kevin acts (he approves in keg-stamper and answers with the
 * buttons sent below, never by code).
 */
function actionName(ticket: string, titleOf: TitleOf): string {
  return titleOf(ticket) ?? 'an untitled ticket';
}

function bullet(text: string): string {
  return `- ${text}`;
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

// ---- needs Kevin -------------------------------------------------------------------------------

function hoursSince(iso: string, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - Date.parse(iso)) / MS_PER_HOUR));
}

/** One line for every self-deploy waiting for Kevin's keg-stamper tap. */
function parkedLine(parked: readonly ParkedSelfDeploy[], now: Date, titleOf: TitleOf): string | undefined {
  if (parked.length === 0) return undefined;
  const oldestMs = Math.min(...parked.map((row) => Date.parse(row.parkedAt)));
  const waited = hoursSince(new Date(oldestMs).toISOString(), now);
  const names = parked.map((row) => actionName(flatten(row.ticket, MAX_REASON_LENGTH), titleOf));
  if (parked.length === 1) return bullet(`Approve the deploy of ${names[0] ?? ''} in keg-stamper; it has waited ${waited} h.`);
  return bullet(`Approve ${parked.length} deploys in keg-stamper: ${namedList(names, 0, parked.length)}. The oldest has waited ${waited} h.`);
}

interface BlockedGroup {
  project: string;
  blocker: PlainBlocker;
  tickets: string[];
}

/** Groups blocked tickets by project and kind of blocker, in the order the groups first appear. */
function groupBlocked(stats: WindowStats, wantKevin: boolean, skip: ReadonlySet<string>): BlockedGroup[] {
  const groups = new Map<string, BlockedGroup>();
  const blocked = [...stats.projects].flatMap(([project, data]) => data.blocked.map((item) => ({ project, item })));
  for (const { project, item } of blocked) {
    if (item.blocker.needsKevin !== wantKevin || skip.has(item.ticket)) continue;
    const key = JSON.stringify([project, item.blocker.phrase]);
    const group = groups.get(key) ?? { project, blocker: item.blocker, tickets: [] };
    group.tickets.push(item.ticket);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** "overpour: fix login (OVERPOUR-31) is waiting for your input (details in Workbench)." */
function kevinBlockedLine(group: BlockedGroup, titleOf: TitleOf): string {
  const names = group.tickets.map((ticket) => actionName(ticket, titleOf));
  if (names.length === 1) return bullet(`${group.project}: ${names[0] ?? ''} is ${group.blocker.phrase}.`);
  return bullet(`${group.project}: ${names.length} tickets are ${group.blocker.phrase}: ${namedList(names, 0, names.length)}.`);
}

/** The first blocked ticket of a group, by its title; never by its code. */
function blockedName(group: BlockedGroup, titleOf: TitleOf): string {
  if (group.tickets.length > 1) return `your input on ${group.tickets.length} ${group.project} tickets`;
  return `your input on ${actionName(group.tickets[0] ?? '', titleOf)}`;
}

function missingTokenLine(services: string[]): string | undefined {
  if (services.length === 0) return undefined;
  const named = namedList(services.map((service) => flatten(service, MAX_REASON_LENGTH)), 0, services.length);
  const deploys = plural(services.length, 'its deploys are', 'their deploys are');
  return bullet(`${named}: ${deploys} skipped because Bullpen has no Keg token. Add the secret keg-minter-token to Bullpen's vault and list ${JSON.stringify([KEG_MINTER_NAME])} as a deployer in Keg.`);
}

function countNeed(count: number, one: string, many: (n: number) => string): Need | undefined {
  if (count <= 0) return undefined;
  return { line: bullet(count === 1 ? one : many(count)), items: count };
}

/** One line of the needs section and how many things on it wait for Kevin ("Approve 2 deploys" is 2). */
interface Need {
  line: string;
  items: number;
  /** What the short brief calls it ("a deploy to approve"); undefined for questions, which it only counts. */
  name?: string;
}

function need(line: string | undefined, items = 1, name?: string): Need | undefined {
  if (line === undefined) return undefined;
  return name === undefined ? { line, items } : { line, items, name };
}

function needs(list: Array<Need | undefined>): Need[] {
  return list.filter((item): item is Need => item !== undefined);
}

/** The opening line: how many things need Kevin, or that nothing does. */
function opening(name: string, list: readonly Need[]): string {
  const count = list.reduce((sum, item) => sum + item.items, 0);
  if (count === 0) return `${name}: nothing needs you.`;
  return `${name}: ${count} ${plural(count, 'thing needs', 'things need')} you.`;
}

// ---- done and stuck ----------------------------------------------------------------------------

/** "overpour: fix login, dark mode and 3 more." */
function doneLine(project: string, done: readonly string[], titleOf: TitleOf): string {
  const names = done.map(titleOf).filter((title): title is string => title !== undefined);
  const unnamed = done.length - names.length;
  if (names.length === 0) return bullet(`${project}: ${tickets(done.length)} finished.`);
  return bullet(`${project}: ${namedList(names, unnamed)}.`);
}

function doneSection(heading: string, stats: WindowStats, titleOf: TitleOf): string[] {
  const projects = [...stats.projects.entries()].filter(([, data]) => data.done.length > 0);
  if (projects.length === 0) return [];
  const lines = projects.slice(0, MAX_DONE_PROJECTS).map(([project, data]) => doneLine(project, data.done, titleOf));
  const more = projects.length - MAX_DONE_PROJECTS;
  if (more > 0) lines.push(bullet(`and work in ${more} more ${plural(more, 'project', 'projects')}.`));
  return [heading, ...lines];
}

/** "overpour: 3 tickets, waiting on Keg (fix login, dark mode and 1 more)." */
function stuckLine(group: BlockedGroup, titleOf: TitleOf): string {
  const names = group.tickets.map(titleOf).filter((title): title is string => title !== undefined);
  const unnamed = group.tickets.length - names.length;
  if (group.tickets.length === 1) return bullet(`${group.project}: ${names[0] ?? '1 ticket'}, ${group.blocker.phrase}.`);
  const which = names.length === 0 ? '' : ` (${namedList(names, unnamed)})`;
  return bullet(`${group.project}: ${tickets(group.tickets.length)}, ${group.blocker.phrase}${which}.`);
}

function stuckSection(stats: WindowStats, skip: ReadonlySet<string>, titleOf: TitleOf): string[] {
  const groups = groupBlocked(stats, false, skip);
  if (groups.length === 0) return [];
  const lines = groups.slice(0, MAX_STUCK_GROUPS).map((group) => stuckLine(group, titleOf));
  const rest = groups.slice(MAX_STUCK_GROUPS).reduce((sum, group) => sum + group.tickets.length, 0);
  if (rest > 0) lines.push(bullet(`and ${tickets(rest)} more; Workbench has the details.`));
  return ['Stuck:', ...lines];
}

// ---- worth knowing -----------------------------------------------------------------------------

function readingFor(readings: WindowReading[], window: WindowReading['window']): WindowReading | undefined {
  return readings.find((reading) => reading.window === window);
}

/** The pace is news only when it holds work back. */
function weeklyPaceNews({ db, readings, now }: BriefInput): string | undefined {
  const sprint = isSprintNow(db, now);
  const line = isWeeklyPaceTight(readings, now, sprint) ? weeklyPaceLine(readings, now, sprint) : undefined;
  return line === undefined ? undefined : bullet(line);
}

/** Usage is news only when it is high. */
function highUsageLine(readings: WindowReading[], tz: string): string | undefined {
  const fiveHour = readingFor(readings, 'five_hour');
  const week = readingFor(readings, 'seven_day');
  const parts: string[] = [];
  if (fiveHour !== undefined && fiveHour.utilization >= HIGH_FIVE_HOUR) {
    const resets = fiveHour.resetsAt === undefined ? '' : `, resets ${clockTime(new Date(fiveHour.resetsAt * MS_PER_SECOND), tz)}`;
    parts.push(`${percent(fiveHour.utilization)}% of the 5-hour limit${resets}`);
  }
  if (week !== undefined && week.utilization >= HIGH_WEEK) parts.push(`${percent(week.utilization)}% of the weekly limit`);
  return parts.length === 0 ? undefined : bullet(`Usage is high: ${parts.join(' and ')}.`);
}

/** Code-composed alert text is shown on one line, at most this long. */
const MAX_HELD_LINE_LENGTH = 160;
/** Held alerts quoted in the brief; the rest are counted. */
const MAX_HELD_SHOWN = 3;

/** A ticket code inside code-composed alert text ("run for OVERPOUR-31 failed"). */
const TICKET_CODE = /\b[A-Z][A-Z0-9]*-\d+\b/g;

/** Alert text with each ticket code replaced by the work's title, or "a ticket" when the title is unknown. */
function alertText(text: string, titleOf: TitleOf): string {
  return text.replace(TICKET_CODE, (code) => {
    const title = titleOf(code);
    return title === undefined ? 'a ticket' : `'${title}'`;
  });
}

/**
 * Alerts held during quiet hours (identical ones once), quoted because the brief is the only place Kevin will
 * see them (held notices are cleared after it). They are composed by code, never blocker or coordinator text;
 * ticket codes in them name no action, so each becomes the work's title.
 */
function heldLines(held: Notice[], titleOf: TitleOf): string[] {
  const texts = [...new Set(held.map((notice) => flatten(alertText(notice.text, titleOf), MAX_HELD_LINE_LENGTH)))];
  const lines = texts.slice(0, MAX_HELD_SHOWN).map((text) => bullet(`Alert held overnight: ${text}`));
  const more = texts.length - MAX_HELD_SHOWN;
  if (more > 0) lines.push(bullet(`and ${more} more held ${plural(more, 'alert', 'alerts')}; ask Leon for them.`));
  return lines;
}

/** Every ticket the brief names (done, blocked or parked). */
function namedTickets(stats: WindowStats, parked: readonly ParkedSelfDeploy[]): Set<string> {
  const named = parkedTickets(parked);
  for (const data of stats.projects.values()) {
    for (const ticket of data.done) named.add(ticket);
    for (const item of data.blocked) named.add(item.ticket);
  }
  return named;
}

/** Kevin's (or Leon's) holds in force at brief time, counted. */
function holdLine(db: DatabaseSync, now: Date): string | undefined {
  const count = listActiveHolds(db, now).length;
  return count === 0 ? undefined : bullet(`${tickets(count)} on hold.`);
}

function triageStuckLine(db: DatabaseSync, now: Date): string | undefined {
  const stuck = latestStuckCount(db, now);
  return stuck === 0 ? undefined : bullet(`Triage is stuck on ${tickets(stuck)}.`);
}

function selfDeployTrouble(rows: readonly KegSelfDeployRow[]): string | undefined {
  const line = selfDeployTroubleLine(rows);
  return line === undefined ? undefined : bullet(line);
}

function compact(lines: Array<string | undefined>): string[] {
  return lines.filter((line): line is string => line !== undefined);
}

function fyiSection(lines: Array<string | undefined>): string[] {
  const shown = compact(lines);
  return shown.length === 0 ? [] : ['Also:', ...shown];
}

/** Tickets whose deploy waits in keg-stamper: named once, in the parked line, never again as blocked. */
function parkedTickets(parked: readonly ParkedSelfDeploy[]): Set<string> {
  return new Set(parked.map((row) => flatten(row.ticket, MAX_REASON_LENGTH)));
}

function sentDecisionList(already: readonly SentDecision[]): string {
  return already.map((decision) => (decision.link === undefined ? decision.ticket : `${decision.ticket} ${decision.link}`)).join(', ');
}

export type DecisionPlace = 'sent' | 'queue' | 'telegram' | 'failed';

const DECISION_PLACES: readonly DecisionPlace[] = ['sent', 'queue', 'telegram', 'failed'];

const PLACE_WORDS: Record<DecisionPlace, string> = {
  sent: 'sent below with buttons',
  queue: 'waiting in the queue',
  telegram: 'waiting for Telegram to recover',
  failed: 'not sent',
};

interface DecisionCounts {
  places: readonly DecisionPlace[];
  more: number;
  already: readonly SentDecision[];
}

interface PlaceGroup {
  place: DecisionPlace;
  count: number;
}

function isAre(count: number): string {
  return plural(count, 'is', 'are');
}

function placeGroups(places: readonly DecisionPlace[]): PlaceGroup[] {
  return DECISION_PLACES.map((place) => ({ place, count: places.filter((each) => each === place).length })).filter((group) => group.count > 0);
}

function mixedPlaces(groups: readonly PlaceGroup[]): string {
  const parts = groups.map((group) => `${group.count} ${isAre(group.count)} ${PLACE_WORDS[group.place]}`);
  const last = parts.pop() ?? '';
  return `${parts.join(', ')} and ${last}`;
}

function belowPart(counts: DecisionCounts): string {
  const sent = counts.places.length;
  const groups = placeGroups(counts.places);
  const of = `the first ${sent} of the other ${sent + counts.more}`;
  const [only] = groups;
  if (groups.length === 1 && only !== undefined) return counts.more > 0 ? `${of} are ${PLACE_WORDS[only.place]}` : `${sent} ${isAre(sent)} ${PLACE_WORDS[only.place]}`;
  return counts.more > 0 ? `of ${of}, ${mixedPlaces(groups)}` : mixedPlaces(groups);
}

function withSentDecisions(counts: DecisionCounts): Need {
  const { places, more, already } = counts;
  const total = places.length + more + already.length;
  const head = `Answer ${total} ticket ${plural(total, 'decision', 'decisions')}: ${already.length} already sent (${sentDecisionList(already)})`;
  const line = places.length + more === 0 ? `${head}.` : `${head}; ${belowPart(counts)}.`;
  return { line: bullet(line), items: total };
}

function unsentPart(counts: DecisionCounts): string {
  const sent = counts.places.length;
  const groups = placeGroups(counts.places);
  const [only] = groups;
  if (groups.length !== 1 || only === undefined) return counts.more > 0 ? `of the first ${sent}, ${mixedPlaces(groups)}` : mixedPlaces(groups);
  if (counts.more > 0) return `the first ${sent} ${isAre(sent)} ${PLACE_WORDS[only.place]}`;
  return sent === 1 ? `it is ${PLACE_WORDS[only.place]}` : `they are ${PLACE_WORDS[only.place]}`;
}

function decisionCountsOf(input: BriefInput): DecisionCounts {
  return { places: input.decisionPlaces ?? [], more: input.moreDecisions ?? 0, already: input.sentDecisions ?? [] };
}

/** "Answer 9 ticket decisions; the first 8 are sent below with buttons." */
function decisionNeed(counts: DecisionCounts): Need | undefined {
  if (counts.already.length > 0) return withSentDecisions(counts);
  const total = counts.places.length + counts.more;
  if (total <= 0) return undefined;
  return { line: bullet(`Answer ${total} ticket ${plural(total, 'decision', 'decisions')}; ${unsentPart(counts)}.`), items: total };
}

/** Every ticket's latest state over the Kevin lookback: where tickets still blocked on Kevin are found. */
function standingStats(db: DatabaseSync, now: Date): WindowStats {
  return gatherStats(db, new Date(now.getTime() - KEVIN_BLOCK_LOOKBACK_MS), now);
}

/** Tickets whose latest state is a block on Kevin (cause user_input), however long ago; the runner checks these in Workbench. */
export function standingKevinBlocks(db: DatabaseSync, now: Date): string[] {
  return groupBlocked(standingStats(db, now), true, new Set()).flatMap((group) => group.tickets);
}

/**
 * Ticket-level needs: parked deploys, then tickets blocked on Kevin, grouped. Both come from current state
 * (parked runs; each ticket's latest event over the lookback), not from the report's window, so a ticket that
 * blocked before the window still leads the brief until it moves.
 */
function ticketNeeds(standing: WindowStats, parked: readonly ParkedSelfDeploy[], resolved: ReadonlySet<string> | undefined, now: Date, titleOf: TitleOf): Need[] {
  const skip = new Set([...parkedTickets(parked), ...(resolved ?? [])]);
  const blocked = groupBlocked(standing, true, skip).map((group) => need(kevinBlockedLine(group, titleOf), group.tickets.length, blockedName(group, titleOf)));
  const deploys = parked.length === 1 ? 'a deploy to approve' : `${parked.length} deploys to approve`;
  return needs([need(parkedLine(parked, now, titleOf), parked.length, deploys), ...blocked]);
}

// ---- the brief ---------------------------------------------------------------------------------

/** What both the brief's summary and its detail are built from. */
interface ReportBase {
  stats: WindowStats;
  titleOf: TitleOf;
  parked: ParkedSelfDeploy[];
  wanted: Need[];
}

function triageCountOf(input: BriefInput): number {
  return input.triageQuestions ?? unsentTriageQuestions(input.db, input.since, input.now).length;
}

function briefBase(input: BriefInput): ReportBase {
  const stats = gatherStats(input.db, input.since, input.now);
  const standing = standingStats(input.db, input.now);
  const titleOf = titleSource(input.db, [stats, standing], input.titles);
  const parked = parkedSelfDeploys(input.db);
  const tess = triageCountOf(input);
  const wanted = needs([
    ...ticketNeeds(standing, parked, input.resolved, input.now, titleOf),
    decisionNeed(decisionCountsOf(input)),
    countNeed(tess, 'Answer Tess\'s question about a new ticket; it is sent below.', (n) => `Answer Tess's ${n} questions about new tickets; they are sent below.`),
    countNeed(input.openQuestions, 'Leon is waiting for your reply to a question.', (n) => `Leon is waiting for your replies to ${n} questions.`),
    need(missingTokenLine(input.missingKegTokens), 1, `a Keg token for ${namedList(input.missingKegTokens.map((service) => flatten(service, MAX_REASON_LENGTH)), 0, input.missingKegTokens.length)}`),
  ]);
  return { stats, titleOf, parked, wanted };
}

/** The morning brief's full detail, built from the event log in code (no model call): sent only on request. */
export function briefDetail(input: BriefInput): string {
  const { stats, titleOf, parked, wanted } = briefBase(input);
  const since = dayTime(input.since, input.tz);
  const done = doneSection(`Done since ${since}:`, stats, titleOf);
  const stuck = stuckSection(stats, parkedTickets(parked), titleOf);
  const ready = input.readyCount === undefined || input.readyCount === 0 ? '' : ` ${tickets(input.readyCount)} ${plural(input.readyCount, 'is', 'are')} Ready.`;
  const quiet = !stats.ran && stats.projects.size === 0 ? `Nothing ran since ${since}.${ready}` : undefined;
  return compact([
    opening('Morning brief', wanted),
    ...wanted.map((item) => item.line),
    quiet,
    ...done,
    ...stuck,
    ...(input.flow === undefined ? [] : flowLines(input.flow)),
    ...fyiSection([
      selfDeployTrouble(input.selfDeploys ?? []),
      highUsageLine(input.readings, input.tz),
      weeklyPaceNews(input),
      input.learnedLine === undefined ? undefined : bullet(flatten(input.learnedLine, MAX_AUDIT_LINE_LENGTH)),
      input.failoverLine === undefined ? undefined : bullet(input.failoverLine),
      triageStuckLine(input.db, input.now),
      holdLine(input.db, input.now),
      ...heldLines(input.held, titleOf),
    ]),
  ]).join('\n');
}

// ---- the digest --------------------------------------------------------------------------------

function peakReading(readings: WindowReading[], window: WindowReading['window']): WindowReading | undefined {
  const values = readings.filter((reading) => reading.window === window);
  if (values.length === 0) return undefined;
  return values.reduce((top, reading) => (reading.utilization > top.utilization ? reading : top));
}

/** The week's peak usage, only when it was high; no reset time (it has passed). */
function highPeakLine(readings: WindowReading[]): string | undefined {
  const peaks = compact([peakReading(readings, 'five_hour'), peakReading(readings, 'seven_day')].map((reading) => {
    if (reading === undefined) return undefined;
    const high = reading.window === 'five_hour' ? HIGH_FIVE_HOUR : HIGH_WEEK;
    if (reading.utilization < high) return undefined;
    return `${percent(reading.utilization)}% of the ${reading.window === 'five_hour' ? '5-hour' : 'weekly'} limit`;
  }));
  return peaks.length === 0 ? undefined : bullet(`Usage peaked at ${peaks.join(' and ')}.`);
}

/** BULLPEN-123: one line per project whose outside pushes were muted this week. */
function mutedPushLines(db: DatabaseSync, since: Date, now: Date): string[] {
  return [...mutedPushCounts(db, since, now)].map(([project, count]) => bullet(`${count} outside ${count === 1 ? 'push' : 'pushes'} to ${project}, muted.`));
}

function overflowLine(usd: number): string | undefined {
  return usd > 0 ? bullet(`Runs off the subscription (API credit and OpenRouter) cost $${usd.toFixed(2)}.`) : undefined;
}

function digestBase(input: DigestInput): ReportBase {
  const stats = gatherStats(input.db, input.since, input.now);
  const standing = standingStats(input.db, input.now);
  const titleOf = titleSource(input.db, [stats, standing], input.titles);
  const parked = parkedSelfDeploys(input.db);
  return { stats, titleOf, parked, wanted: ticketNeeds(standing, parked, input.resolved, input.now, titleOf) };
}

/** The weekly digest's full detail, built from the event log in code (no model call), in the brief's style: sent only on request. */
export function digestDetail(input: DigestInput): string {
  const { stats, titleOf, parked, wanted } = digestBase(input);
  const since = dayTime(input.since, input.tz);
  const done = doneSection(`Done this week (since ${since}):`, stats, titleOf);
  const stuck = stuckSection(stats, parkedTickets(parked), titleOf);
  const quiet = !stats.ran && stats.projects.size === 0 ? `Nothing ran since ${since}.` : undefined;
  const auditLine = input.auditLine === undefined ? undefined : bullet(flatten(input.auditLine, MAX_AUDIT_LINE_LENGTH));
  return compact([
    opening('Weekly digest', wanted),
    ...wanted.map((item) => item.line),
    quiet,
    ...done,
    ...stuck,
    ...(input.flow === undefined ? [] : flowLines(input.flow)),
    ...fyiSection([input.approvalLine === undefined ? undefined : bullet(input.approvalLine), highPeakLine([...stats.usageReadings, ...input.readings]), overflowLine(input.overflowUsd), ...mutedPushLines(input.db, input.since, input.now), auditLine, input.runtimeLine === undefined ? undefined : bullet(input.runtimeLine), input.capabilityLine === undefined ? undefined : bullet(input.capabilityLine)]),
  ]).join('\n');
}

// ---- the big picture (BULLPEN-169) -------------------------------------------------------------

/** Projects named in the summary's "finished" sentence; the rest are counted. */
const MAX_SUMMARY_PROJECTS = 3;
const DETAILS_HINT = 'Reply "details" (or ask about any part) for more.';
const DETAILS_SUFFIX = ' (details in Workbench)';

/** "5 tickets stuck (mostly: waiting on Keg)": every stuck ticket not on Kevin, by its most common reason. */
function stuckPart(stats: WindowStats, parked: readonly ParkedSelfDeploy[]): string | undefined {
  const groups = groupBlocked(stats, false, parkedTickets(parked));
  const count = groups.reduce((sum, group) => sum + group.tickets.length, 0);
  const top = groups.reduce<BlockedGroup | undefined>((best, group) => (best === undefined || group.tickets.length > best.tickets.length ? group : best), undefined);
  if (top === undefined) return undefined;
  const phrase = top.blocker.phrase.endsWith(DETAILS_SUFFIX) ? top.blocker.phrase.slice(0, -DETAILS_SUFFIX.length) : top.blocker.phrase;
  const reasons = new Set(groups.map((group) => group.blocker.phrase));
  return `${tickets(count)} stuck (${reasons.size === 1 ? '' : 'mostly: '}${phrase})`;
}

function finishedCount(stats: WindowStats): { count: number; projects: string[] } {
  const projects = [...stats.projects].filter(([, data]) => data.done.length > 0);
  return { count: projects.reduce((sum, [, data]) => sum + data.done.length, 0), projects: projects.map(([project]) => project) };
}

interface Picture {
  /** "Morning brief" or "Weekly digest". */
  name: string;
  /** "day" or "week", for the quiet line. */
  period: string;
  /** "since Mon 08:00" or "this week". */
  when: string;
  base: ReportBase;
  /** What is stuck or broke, each a short phrase; none: nothing did. */
  trouble: Array<string | undefined>;
  /** More plain sentences worth Kevin's attention (the week's backup billing, the release approval rate). */
  extra?: Array<string | undefined>;
}

/**
 * A few plain sentences: what finished, what is stuck or broke, and each thing only Kevin can do on its own line.
 * A quiet period (nothing finished, nothing stuck or broken) is one line, plus Kevin's actions if any.
 */
function bigPicture(picture: Picture): string {
  const { count, projects } = finishedCount(picture.base.stats);
  const trouble = compact(picture.trouble);
  const extra = compact(picture.extra ?? []);
  const quiet = count === 0 && trouble.length === 0 && extra.length === 0;
  const finished = count === 0
    ? `${picture.name}: nothing finished ${picture.when}.`
    : `${picture.name}: ${tickets(count)} finished ${picture.when}, in ${namedList(projects, 0, MAX_SUMMARY_PROJECTS)}.`;
  const wanted = picture.base.wanted;
  const items = wanted.reduce((sum, item) => sum + item.items, 0);
  const needsLine = items === 0 ? (quiet ? undefined : 'Nothing needs you.') : `${items} ${plural(items, 'thing needs', 'things need')} you:`;
  return compact([
    quiet ? `${picture.name}. Quiet ${picture.period}: nothing shipped, nothing broke.` : finished,
    trouble.length === 0 ? undefined : `Trouble: ${namedList(trouble, 0, trouble.length)}.`,
    ...extra,
    needsLine,
    ...wanted.map((item) => item.line),
    quiet ? undefined : DETAILS_HINT,
  ]).join('\n');
}

function staleWaitLine(groups: readonly StaleWaitGroup[] | undefined): string | undefined {
  const aged = (groups ?? []).filter((group) => !group.inconclusive);
  const unknown = (groups ?? []).filter((group) => group.inconclusive).reduce((sum, group) => sum + group.tickets.length, 0);
  const count = aged.reduce((sum, group) => sum + group.tickets.length, 0);
  const agedPart = count === 0 ? undefined : `${count} ${plural(count, 'ticket has', 'tickets have')} been blocked over ${STALE_WAIT_DAYS} days: ${aged.map(describeGroup).join('; ')}`;
  const unknownPart = unknown === 0 ? undefined : `${unknown} ${plural(unknown, 'ticket has', 'tickets have')} no recorded block time`;
  return [agedPart, unknownPart].filter((part) => part !== undefined).join('; ') || undefined;
}

function describeGroup(group: StaleWaitGroup): string {
  return `${group.tickets.length} on ${group.cause}, ${group.missingOwner ? 'no owner named' : `owner ${group.owner}`}`;
}

function countPart(count: number, one: string, many: string): string | undefined {
  return count === 0 ? undefined : count === 1 ? one : many;
}

/** The morning brief Kevin gets: the big picture only (BULLPEN-169). */
export function buildBrief(input: BriefInput): string {
  const base = briefBase(input);
  const alerts = new Set(input.held.map((notice) => notice.text)).size;
  const triage = latestStuckCount(input.db, input.now);
  const usageTight = highUsageLine(input.readings, input.tz) !== undefined || weeklyPaceNews(input) !== undefined;
  const trouble = compact([
    stuckPart(base.stats, base.parked),
    staleWaitLine(input.staleWaits),
    countPart(alerts, '1 alert overnight', `${alerts} alerts overnight`),
    selfDeployTroubleLine(input.selfDeploys ?? []) === undefined ? undefined : "one of Bullpen's own deploys went wrong",
    countPart(triage, 'triage stuck on 1 ticket', `triage stuck on ${triage} tickets`),
    usageTight ? 'usage near its limit' : undefined,
  ]);
  const { count, projects } = finishedCount(base.stats);
  const actions = base.wanted.filter((item) => item.name !== undefined);
  const questions = base.wanted.filter((item) => item.name === undefined).reduce((sum, item) => sum + item.items, 0);
  // "It's next" only for what goes out right behind this message: not what waits in the queue.
  const asked = triageCountOf(input) + decisionCountsOf(input).places.filter((place) => place === 'sent').length;
  return dailyBrief({
    finished: count === 0 ? 'nothing finished' : `${tickets(count)} finished, mostly in ${namedList(projects, 0, MAX_SUMMARY_PROJECTS)}`,
    ...(trouble.length === 0 ? {} : { problem: `${namedList(trouble, 0, trouble.length)}.` }),
    ...(actions[0]?.name === undefined ? {} : { firstAction: actions[0].name }),
    otherActions: actions.reduce((sum, item) => sum + item.items, 0) - (actions[0]?.items ?? 0),
    questions,
    questionsFollow: questions > 0 && asked >= questions,
  });
}

/** The brief's Log button, when the log holds anything. No counter or dump: the log is read on tap. */
function logButtons(db: DatabaseSync, now: Date): NoticeButton[] {
  return logCounts(db, now).lastWeek === 0 ? [] : [{ label: 'Log', data: QUEUE_LOG_DATA }];
}

/** The weekly digest Kevin gets: the big picture only (BULLPEN-169). */
export function buildDigest(input: DigestInput): string {
  const base = digestBase(input);
  return bigPicture({
    name: 'Weekly digest',
    period: 'week',
    when: 'this week',
    base,
    trouble: [stuckPart(base.stats, base.parked), highPeakLine([...base.stats.usageReadings, ...input.readings]) === undefined ? undefined : 'usage peaked near its limit'],
    extra: [input.overflowUsd > 0 ? `Backup billing (API credit and OpenRouter) cost $${input.overflowUsd.toFixed(2)}.` : undefined, input.approvalLine],
  });
}

/**
 * Tickets the report names whose events carry no title: the runner looks these up. Action lines come first
 * (parked deploys, then tickets blocked on Kevin), so the cap never costs the lines that show codes their title.
 */
export function ticketsWithoutTitles(db: DatabaseSync, since: Date, now: Date, kevinBlocks: readonly string[]): string[] {
  const stats = gatherStats(db, since, now);
  const standing = standingStats(db, now);
  const parked = parkedSelfDeploys(db);
  const named = new Set<string>([...parkedTickets(parked), ...kevinBlocks, ...namedTickets(stats, parked)]);
  return [...named]
    .filter((ticket) => !ticket.startsWith(NO_TICKET_PREFIX) && !stats.titles.has(ticket) && !standing.titles.has(ticket))
    .slice(0, MAX_TITLE_LOOKUPS);
}

export interface BriefRunnerDeps {
  db: DatabaseSync;
  redactor: Redactor;
  notifier: Pick<Notifier, 'notify' | 'takeHeld' | 'editByRef'>;
  tz: string;
  now: () => Date;
  /** Ready tickets across projects (Workbench). A failure only omits the Queue count. */
  readyCount: () => Promise<number>;
  /** Keg services whose token is missing from the vault. A failure only omits the Skipped line. */
  missingKegTokens: () => Promise<string[]>;
  /** The latest weekly audit summary, when there is one. */
  auditLine?: () => string | undefined;
  /** BULLPEN-145: the weekly digest's models-and-fast-mode line; absent (flag off): none. */
  runtimeLine?: () => string | undefined;
  /** BULLPEN-203: the weekly digest's capability-check line; absent or undefined: none. */
  capabilityLine?: () => string | undefined;
  /** BULLPEN-130: the daily "Learned / changed" line for the morning brief. */
  learnedLine?: () => string | undefined;
  staleWaits?: () => Promise<StaleWaitGroup[]>;
  /** BULLPEN-159: the morning brief's backup-billing line. */
  failoverLine?: () => string;
  /** Keg's bullpen self-deploys since an ISO time. A failure only omits the Self-deploys lines; none: never listed. */
  selfDeploys?: (sinceIso: string) => Promise<KegSelfDeployRow[]>;
  /**
   * BULLPEN-66: reads a ticket and its blocker, so a decision whose ticket is no longer blocked on it is not resent. Absent: all are sent.
   * BULLPEN-50: also names tickets whose events carry no title. Absent: those are counted, not named.
   */
  ticketState?: (id: string) => Promise<TicketState>;
  /** BULLPEN-267: the shipped history's flow for the detail; undefined (not built, or failed): no section. */
  flow?: () => Promise<Flow | undefined>;
}

function previousFire(lastFireAt: string | undefined, now: Date, fallbackMs: number): Date {
  return lastFireAt === undefined ? new Date(now.getTime() - fallbackMs) : new Date(lastFireAt);
}

function lastReportAt(deps: BriefRunnerDeps, kind: ReportKind): Date | undefined {
  const report = latestReport(deps.db, kind);
  return report === undefined ? undefined : new Date(report.at);
}

function reportWindowStart(deps: BriefRunnerDeps, kind: ReportKind, job: Job, now: Date, fallbackMs: number): Date {
  const fired = previousFire(job.lastFireAt, now, fallbackMs);
  const reported = lastReportAt(deps, kind);
  if (reported === undefined || reported > now) return fired;
  return reported;
}

function alreadyReported(deps: BriefRunnerDeps, kind: ReportKind, fireAt: Date): boolean {
  const reported = lastReportAt(deps, kind);
  return reported !== undefined && reported >= fireAt && reported <= deps.now();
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

/** BULLPEN-101: the ticket with its title when the brief can read it; the code alone when it cannot. */
async function headingFor(deps: BriefRunnerDeps, id: string): Promise<TicketHeading> {
  if (deps.ticketState === undefined) return { id };
  try {
    return { id, title: (await deps.ticketState(id)).ticket.title };
  } catch {
    return { id };
  }
}

/** One failed read of stale waits costs the brief only that section (logged); the rest of the brief still goes out. */
async function staleWaitsOrUndefined(deps: BriefRunnerDeps): Promise<StaleWaitGroup[] | undefined> {
  if (deps.staleWaits === undefined) return undefined;
  try {
    return await deps.staleWaits();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: BRIEF_ACTOR, kind: 'error', payload: { stage: 'brief_stale_waits', message } });
    return undefined;
  }
}

/** The flow, or nothing: a failed read costs the report only its "Where work waits" section (logged). */
async function flowOrEmpty(deps: BriefRunnerDeps): Promise<{ flow?: Flow }> {
  try {
    const flow = await deps.flow?.();
    return flow === undefined ? {} : { flow };
  } catch (error) {
    logSendFailure(deps, 'brief_flow', error);
    return {};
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

async function selfDeploysOrUndefined(deps: BriefRunnerDeps, now: Date, windowMs: number = SELF_DEPLOY_WINDOW_MS): Promise<KegSelfDeployRow[] | undefined> {
  if (deps.selfDeploys === undefined) return undefined;
  try {
    const rows = await deps.selfDeploys(new Date(now.getTime() - windowMs).toISOString());
    recordSelfDeploys(deps.db, rows); // BULLPEN-201: the approval rate's record
    return rows;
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

const QUESTION_LOOKBACK_MS = 2 * 24 * 60 * 60 * 1000;
const SHOWN_RESULTS: readonly NotifyResult[] = ['sent', 'queued', 'waiting', 'updated'];

/**
 * After the brief: one message per Tess question in the window, with a tap button per option. One message
 * each, because a tap removes every button of its message. A failed send is logged; the brief stands.
 */
async function sendTriageQuestions(deps: BriefRunnerDeps, since: Date, now: Date): Promise<void> {
  // Scanned over a fixed lookback, not the brief's window: a question that was held (not delivered) is asked again.
  for (const question of unsentTriageQuestions(deps.db, since, now)) await sendTriageQuestion(deps, question);
}

/** What goes out behind the brief, so the brief counts exactly these. */
function unsentTriageQuestions(db: DatabaseSync, since: Date, now: Date): BlockedQuestion[] {
  // Never less than the brief's own window: after skipped briefs that window reaches back further.
  const lookback = new Date(Math.min(since.getTime(), now.getTime() - QUESTION_LOOKBACK_MS));
  return latestQuestionPerTicket(blockedQuestionsSince(db, lookback, now))
    .filter((question) => !questionAlreadyShown(db, question) && !isWithdrawnButton(db, `triage:${question.eventId}:0`));
}

async function sendTriageQuestion(deps: BriefRunnerDeps, question: BlockedQuestion): Promise<void> {
  try {
    const result = await deps.notifier.notify({ kind: 'question', text: question.recommended === undefined ? question.question : singleQuestion({ question: question.question, option: question.recommended.option, reason: question.recommended.reason }), ref: triageNoticeRef(question.eventId), buttons: triageButtons(question), tickets: [await headingFor(deps, question.ticket)] });
    // Only a question that reached Kevin (or is queued for him) counts as shown; a held or logged one is asked again.
    if (SHOWN_RESULTS.includes(result)) appendEvent(deps.db, deps.redactor, { actor: BRIEF_ACTOR, kind: QUESTION_SHOWN_KIND, ticket: question.ticket, payload: { key: questionKey(question) } });
  } catch (error) {
    logSendFailure(deps, 'brief_triage_question_send', error);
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

interface OpenDecisions {
  picked: TicketAsk[];
  queued: boolean;
  more: number;
  already: SentDecision[];
}

/**
 * BULLPEN-66: the open ticket decisions (unanswered, the latest per ticket, still blocked on what they asked).
 * Every one is checked, so the brief's count holds only real ones. LEON-NOTICE: one already sent is only counted and
 * linked; of the never-sent ones (deferred to the brief) the first MAX_BRIEF_DECISIONS are sent.
 */
async function openDecisions(deps: BriefRunnerDeps, now: Date): Promise<OpenDecisions> {
  const unsent: TicketAsk[] = [];
  const already: SentDecision[] = [];
  for (const ask of openTicketAsks(deps.db, now)) {
    if (isWithdrawnButton(deps.db, `ask:${ask.eventId}:0`) || !(await stillWaiting(deps, ask))) continue;
    const sent = sentDecision(deps.db, ask.eventId, ask.ticket);
    if (sent === undefined) unsent.push(ask);
    else already.push(sent);
  }
  const picked = unsent.slice(0, MAX_BRIEF_DECISIONS);
  const queued = queueView(deps.db, now).waiting.length > 0;
  return { picked, queued, more: Math.max(0, unsent.length - MAX_BRIEF_DECISIONS), already };
}

/**
 * After the brief, one message per never-sent ticket decision with its original ask buttons, so a tap unblocks the
 * ticket in code. Questions Leon deferred to the brief go out here for the first time, and only once.
 */
async function sendTicketDecisions(deps: BriefRunnerDeps, asks: readonly TicketAsk[]): Promise<DecisionPlace[]> {
  const places: DecisionPlace[] = [];
  for (const ask of asks) places.push(await sendTicketDecision(deps, ask));
  return places;
}

function placeOfResult(result: NotifyResult): DecisionPlace {
  if (result === 'sent' || result === 'updated') return 'sent';
  if (result === 'waiting' || result === 'deduped') return 'queue';
  if (result === 'queued') return 'telegram';
  return 'failed';
}

async function sendTicketDecision(deps: BriefRunnerDeps, ask: TicketAsk): Promise<DecisionPlace> {
  const text = ask.recommended === undefined ? ask.question : singleQuestion({ question: ask.question, option: ask.recommended.option, reason: ask.recommended.reason });
  // The ref records the delivery: a deferred question counts as seen by Kevin from here (ticket-decisions.ts).
  const ref = askNoticeRef(ask.eventId);
  const tickets = [await headingFor(deps, ask.ticket)];
  const notice: Notice = ask.options.length === 0 ? { kind: 'question', text, ref, tickets } : { kind: 'question', text, ref, tickets, buttons: askButtons(ask.eventId, recommendedLabels(ask.options, ask.recommended)) };
  try {
    return placeOfResult(await deps.notifier.notify(notice));
  } catch (error) {
    logSendFailure(deps, 'brief_decision_send', error);
    return 'failed';
  }
}

/** What the runner read from Workbench for the report. */
interface TicketReads {
  /** Titles of tickets whose events carry none. */
  titles: Map<string, string>;
  /** Tickets blocked on Kevin that Workbench reads as no longer blocked (answered or moved there). */
  resolved: Set<string>;
}

/**
 * BULLPEN-50: one Workbench read per ticket, for the Kevin-blocked tickets (still blocked?) and the tickets
 * whose events carry no title (what is it called?). A failed read only leaves that ticket unnamed and, if
 * blocked on Kevin, kept; the first failure is logged.
 */
async function readTickets(deps: BriefRunnerDeps, since: Date, now: Date): Promise<TicketReads> {
  const reads: TicketReads = { titles: new Map(), resolved: new Set() };
  const read = deps.ticketState;
  if (read === undefined) return reads;
  const kevinBlocks = standingKevinBlocks(deps.db, now).slice(0, MAX_TITLE_LOOKUPS);
  const ids = [...new Set([...kevinBlocks, ...ticketsWithoutTitles(deps.db, since, now, kevinBlocks)])];
  const results = await Promise.allSettled(ids.map(async (id) => ({ id, ticket: (await read(id)).ticket })));
  let logged = false;
  for (const result of results) {
    if (result.status === 'fulfilled') {
      recordTicketRead(reads, kevinBlocks, result.value);
      continue;
    }
    if (logged) continue;
    logged = true;
    logSendFailure(deps, 'brief_titles', result.reason);
  }
  return reads;
}

function recordTicketRead(reads: TicketReads, kevinBlocks: readonly string[], read: { id: string; ticket: { title: string; status: string } }): void {
  const { id, ticket } = read;
  if (ticket.title.trim() !== '') reads.titles.set(id, ticket.title);
  if (kevinBlocks.includes(id) && ticket.status !== 'blocked') reads.resolved.add(id);
}

async function sendSummary(deps: BriefRunnerDeps, notice: Notice & { kind: ReportKind }): Promise<boolean> {
  const { kind } = notice;
  try {
    await deps.notifier.notify(notice);
  } catch (error) {
    logSendFailure(deps, `${kind}_send`, error);
    return false;
  }
  return true;
}

function briefRef(fireAt: Date): string {
  return `brief:${fireAt.toISOString()}`;
}

/** Job runner for the `brief` kind. Held notices are cleared only after the brief was sent. */
export function createBriefRunner(deps: BriefRunnerDeps): JobRunner {
  return async (job, fireAt) => {
    if (alreadyReported(deps, 'brief', fireAt)) return 'ok';
    const now = deps.now();
    const since = reportWindowStart(deps, 'brief', job, now, FIRST_BRIEF_LOOKBACK_MS);
    // Asked before the held notices are taken, so a slow Keg or Workbench never delays a brief that already holds them.
    const selfDeploys = await selfDeploysOrUndefined(deps, now);
    const decisions = await openDecisions(deps, now);
    const { titles, resolved } = await readTickets(deps, since, now);
    const readyCount = await readyCountOrUndefined(deps);
    const missingKegTokens = await missingKegTokensOrEmpty(deps);
    const staleWaits = await staleWaitsOrUndefined(deps);
    const flow = await flowOrEmpty(deps);
    const held = deps.notifier.takeHeld();
    const buttons = logButtons(deps.db, now);
    const input: BriefInput = {
      db: deps.db,
      since,
      now,
      tz: deps.tz,
      readings: withDailyPace(deps.db, latestReadings(deps.db, now), now, deps.tz),
      readyCount,
      held: held.notices,
      openQuestions: pendingGeneralAskCount(deps.db),
      missingKegTokens,
      decisionPlaces: decisions.picked.map(() => (decisions.queued ? 'queue' : 'sent')),
      moreDecisions: decisions.more,
      sentDecisions: decisions.already,
      resolved,
      titles,
      ...(selfDeploys === undefined ? {} : { selfDeploys }),
      ...(deps.learnedLine === undefined ? {} : { learnedLine: deps.learnedLine() }),
      ...(staleWaits === undefined ? {} : { staleWaits }),
      ...(deps.failoverLine === undefined ? {} : { failoverLine: deps.failoverLine() }),
      ...flow,
    };
    const ref = briefRef(fireAt);
    // Counted once, before they go out: a sent question reads as shown, and the stored detail must still name it.
    input.triageQuestions = triageCountOf(input);
    const predicted = buildBrief(input);
    if (!(await sendSummary(deps, { kind: 'brief', text: predicted, ref, ...(buttons.length === 0 ? {} : { buttons }) }))) return 'error';
    held.clear();
    await sendTriageQuestions(deps, since, now);
    const actual: BriefInput = { ...input, decisionPlaces: await sendTicketDecisions(deps, decisions.picked) };
    recordReport(deps.db, deps.redactor, { kind: 'brief', at: now.toISOString(), summary: predicted, detail: briefDetail(actual) });
    return 'ok';
  };
}

/** Job runner for the `digest` kind. */
function runtimeLineOf(deps: BriefRunnerDeps): { runtimeLine?: string } {
  const line = deps.runtimeLine?.();
  return line === undefined ? {} : { runtimeLine: line };
}

/** A failure only omits the capability line. */
function capabilityLineOf(deps: BriefRunnerDeps): { capabilityLine?: string } {
  try {
    const line = deps.capabilityLine?.();
    return line === undefined ? {} : { capabilityLine: line };
  } catch (error) {
    appendEvent(deps.db, deps.redactor, { actor: BRIEF_ACTOR, kind: 'error', payload: { stage: 'digest_capability', message: error instanceof Error ? error.message : String(error) } });
    return {};
  }
}

export function createDigestRunner(deps: BriefRunnerDeps): JobRunner {
  return async (job, fireAt) => {
    if (alreadyReported(deps, 'digest', fireAt)) return 'ok';
    const now = deps.now();
    const since = reportWindowStart(deps, 'digest', job, now, FIRST_DIGEST_LOOKBACK_MS);
    const { titles, resolved } = await readTickets(deps, since, now);
    // BULLPEN-201: Keg's newest self-deploys join the record before the 30-day approval rate is read from it.
    await selfDeploysOrUndefined(deps, now, APPROVAL_WINDOW_MS);
    const input: DigestInput = {
      db: deps.db,
      since,
      now,
      tz: deps.tz,
      readings: withDailyPace(deps.db, latestReadings(deps.db, now), now, deps.tz),
      overflowUsd: overflowSpentSince(deps.db, since, now),
      titles,
      resolved,
      ...(deps.auditLine === undefined ? {} : { auditLine: deps.auditLine() }),
      ...runtimeLineOf(deps),
      ...capabilityLineOf(deps),
      ...(await flowOrEmpty(deps)),
      ...(deps.selfDeploys === undefined ? {} : { approvalLine: approvalRateLine(approvalRate(deps.db, now)) }),
    };
    const summary = buildDigest(input);
    if (!(await sendSummary(deps, { kind: 'digest', text: summary }))) return 'error';
    recordReport(deps.db, deps.redactor, { kind: 'digest', at: now.toISOString(), summary, detail: digestDetail(input) });
    return 'ok';
  };
}
