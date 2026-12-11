import type { DatabaseSync } from 'node:sqlite';
import { KEG_MINTER_NAME } from '../clients/keg.js';
import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';
import { parkedSelfDeploys } from '../coordinator/awaiting-deploy.js';
import type { ParkedSelfDeploy } from '../coordinator/awaiting-deploy.js';
import { flattenDirectiveText } from '../directive-notice.js';
import { pendingGeneralAskCount } from '../leon/agent.js';
import { askNoticeRef, MAX_BRIEF_DECISIONS, openTicketAsks, sameBlocker } from '../leon/ticket-decisions.js';
import type { TicketAsk } from '../leon/ticket-decisions.js';
import type { TicketState } from '../clients/workbench.js';
import { askButtons } from './ask-buttons.js';
import { localParts } from '../scheduler/schedule.js';
import type { JobRunner } from '../scheduler/scheduler.js';
import { appendEvent } from '../store/events.js';
import { listActiveHolds } from '../store/holds.js';
import type { Redactor } from '../store/redact.js';
import { blockedQuestionsSince, latestStuckCount } from '../triage/events.js';
import { overflowSpentSince } from '../usage/overflow.js';
import { mutedPushCounts } from '../store/push-mutes.js';
import { latestReadings, readingsFromRateLimitInfo } from '../usage/readings.js';
import type { WindowReading } from '../usage/readings.js';
import { isWeeklyPaceTight, weeklyPaceLine } from '../usage/weekly-pace.js';
import type { Notice, Notifier, TicketHeading } from './notifier.js';
import { ticketSummary } from '../store/ticket-summaries.js';
import { namedList, plainBlocker, STUCK_BLOCKER, tickets, workName } from './plain-words.js';
import type { PlainBlocker } from './plain-words.js';
import { SELF_DEPLOY_WINDOW_MS, selfDeployTroubleLine } from './self-deploy-lines.js';
import { triageButtons } from './triage-buttons.js';
import { tessAsksLine } from './triage-lines.js';

/**
 * BULLPEN-50: the morning brief and weekly digest are short and conversational. They open with what needs
 * Kevin (or one line saying nothing does), then say in plain words what got done per project, then what is
 * stuck but not on him, then anything else worth knowing. Ticket codes appear only next to an action Kevin
 * must take; raw blocker and coordinator text is never shown (plain-words.ts sorts it into a phrase).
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
  /** BULLPEN-159: the backup-billing line (API credit and OpenRouter switches and this month's spend). */
  failoverLine?: string;
  /** Ticket decisions sent right after the brief (BULLPEN-66). */
  decisions?: number;
  /** Open ticket decisions beyond the ones sent (over the cap); counted in the same line. */
  moreDecisions?: number;
  /** Tickets blocked on Kevin that the runner read as no longer blocked in Workbench. */
  resolved?: ReadonlySet<string>;
  /** Ticket titles by id, for tickets whose events carry none (looked up in Workbench by the runner). */
  titles?: ReadonlyMap<string, string>;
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
  titles?: ReadonlyMap<string, string>;
  resolved?: ReadonlySet<string>;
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
}

function need(line: string | undefined, items = 1): Need | undefined {
  return line === undefined ? undefined : { line, items };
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
function weeklyPaceNews(readings: WindowReading[], now: Date): string | undefined {
  const line = isWeeklyPaceTight(readings, now) ? weeklyPaceLine(readings, now) : undefined;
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

/** "Answer 9 ticket decisions; the first 8 are sent below with buttons." */
function decisionNeed(sent: number, more: number): Need | undefined {
  const total = sent + more;
  if (total <= 0) return undefined;
  if (more > 0) return { line: bullet(`Answer ${total} ticket decisions; the first ${sent} ${plural(sent, 'is', 'are')} sent below with buttons.`), items: total };
  return { line: bullet(total === 1 ? 'Answer 1 ticket decision; it is sent below with buttons.' : `Answer ${total} ticket decisions; they are sent below with buttons.`), items: total };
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
  const blocked = groupBlocked(standing, true, skip).map((group) => need(kevinBlockedLine(group, titleOf), group.tickets.length));
  return needs([need(parkedLine(parked, now, titleOf), parked.length), ...blocked]);
}

// ---- the brief ---------------------------------------------------------------------------------

/** The morning brief, built from the event log in code (no model call). */
export function buildBrief(input: BriefInput): string {
  const stats = gatherStats(input.db, input.since, input.now);
  const standing = standingStats(input.db, input.now);
  const titleOf = titleSource(input.db, [stats, standing], input.titles);
  const parked = parkedSelfDeploys(input.db);
  const tess = blockedQuestionsSince(input.db, input.since, input.now).length;
  const wanted = needs([
    ...ticketNeeds(standing, parked, input.resolved, input.now, titleOf),
    decisionNeed(input.decisions ?? 0, input.moreDecisions ?? 0),
    countNeed(tess, 'Answer Tess\'s question about a new ticket; it is sent below.', (n) => `Answer Tess's ${n} questions about new tickets; they are sent below.`),
    countNeed(input.openQuestions, 'Leon is waiting for your reply to a question.', (n) => `Leon is waiting for your replies to ${n} questions.`),
    need(missingTokenLine(input.missingKegTokens)),
  ]);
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
    ...fyiSection([
      selfDeployTrouble(input.selfDeploys ?? []),
      highUsageLine(input.readings, input.tz),
      weeklyPaceNews(input.readings, input.now),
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

/** The weekly digest, built from the event log in code (no model call), in the brief's style. */
export function buildDigest(input: DigestInput): string {
  const stats = gatherStats(input.db, input.since, input.now);
  const standing = standingStats(input.db, input.now);
  const titleOf = titleSource(input.db, [stats, standing], input.titles);
  const parked = parkedSelfDeploys(input.db);
  const wanted = ticketNeeds(standing, parked, input.resolved, input.now, titleOf);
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
    ...fyiSection([highPeakLine([...stats.usageReadings, ...input.readings]), overflowLine(input.overflowUsd), ...mutedPushLines(input.db, input.since, input.now), auditLine, input.runtimeLine === undefined ? undefined : bullet(input.runtimeLine)]),
  ]).join('\n');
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
  notifier: Pick<Notifier, 'notify' | 'takeHeld'>;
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
  /** BULLPEN-130: the daily "Learned / changed" line for the morning brief. */
  learnedLine?: () => string | undefined;
  /** BULLPEN-159: the morning brief's backup-billing line. */
  failoverLine?: () => string;
  /** Keg's bullpen self-deploys since an ISO time. A failure only omits the Self-deploys lines; none: never listed. */
  selfDeploys?: (sinceIso: string) => Promise<KegSelfDeployRow[]>;
  /**
   * BULLPEN-66: reads a ticket and its blocker, so a decision whose ticket is no longer blocked on it is not resent. Absent: all are sent.
   * BULLPEN-50: also names tickets whose events carry no title. Absent: those are counted, not named.
   */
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

/** BULLPEN-101: the ticket with its title when the brief can read it; the code alone when it cannot. */
async function headingFor(deps: BriefRunnerDeps, id: string): Promise<TicketHeading> {
  if (deps.ticketState === undefined) return { id };
  try {
    return { id, title: (await deps.ticketState(id)).ticket.title };
  } catch {
    return { id };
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
      await deps.notifier.notify({ kind: 'approval_request', text: tessAsksLine(question), buttons: triageButtons(question), tickets: [await headingFor(deps, question.ticket)] });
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
 * BULLPEN-66: the open ticket decisions (unanswered, the latest per ticket, still blocked on what they asked).
 * Every one is checked, so the brief's count holds only real ones; the first MAX_BRIEF_DECISIONS are sent.
 */
async function openDecisions(deps: BriefRunnerDeps, now: Date): Promise<{ picked: TicketAsk[]; more: number }> {
  const waiting: TicketAsk[] = [];
  for (const ask of openTicketAsks(deps.db, now)) {
    if (await stillWaiting(deps, ask)) waiting.push(ask);
  }
  return { picked: waiting.slice(0, MAX_BRIEF_DECISIONS), more: Math.max(0, waiting.length - MAX_BRIEF_DECISIONS) };
}

/**
 * After the brief, one message per open ticket decision with its original ask buttons, so a tap unblocks the
 * ticket in code. Questions Leon deferred to the brief go out here for the first time.
 */
async function sendTicketDecisions(deps: BriefRunnerDeps, asks: readonly TicketAsk[]): Promise<void> {
  for (const ask of asks) {
    const text = `Decision waiting: ${ask.question}`;
    // The ref records the delivery: a deferred question counts as seen by Kevin from here (ticket-decisions.ts).
    const ref = askNoticeRef(ask.eventId);
    const tickets = [await headingFor(deps, ask.ticket)];
    const notice: Notice = ask.options.length === 0 ? { kind: 'question', text, ref, tickets } : { kind: 'question', text, ref, tickets, buttons: askButtons(ask.eventId, ask.options) };
    try {
      await deps.notifier.notify(notice);
    } catch (error) {
      logSendFailure(deps, 'brief_decision_send', error);
    }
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

/** Job runner for the `brief` kind. Held notices are cleared only after the brief was sent. */
export function createBriefRunner(deps: BriefRunnerDeps): JobRunner {
  return async (job) => {
    const now = deps.now();
    const since = previousFire(job.lastFireAt, now, FIRST_BRIEF_LOOKBACK_MS);
    // Asked before the held notices are taken, so a slow Keg or Workbench never delays a brief that already holds them.
    const selfDeploys = await selfDeploysOrUndefined(deps, now);
    const decisions = await openDecisions(deps, now);
    const { titles, resolved } = await readTickets(deps, since, now);
    const readyCount = await readyCountOrUndefined(deps);
    const missingKegTokens = await missingKegTokensOrEmpty(deps);
    const held = deps.notifier.takeHeld();
    const text = buildBrief({
      db: deps.db,
      since,
      now,
      tz: deps.tz,
      readings: latestReadings(deps.db, now),
      readyCount,
      held: held.notices,
      openQuestions: pendingGeneralAskCount(deps.db),
      missingKegTokens,
      decisions: decisions.picked.length,
      moreDecisions: decisions.more,
      resolved,
      titles,
      ...(selfDeploys === undefined ? {} : { selfDeploys }),
      ...(deps.learnedLine === undefined ? {} : { learnedLine: deps.learnedLine() }),
      ...(deps.failoverLine === undefined ? {} : { failoverLine: deps.failoverLine() }),
    });
    try {
      await deps.notifier.notify({ kind: 'brief', text });
    } catch (error) {
      logSendFailure(deps, 'brief_send', error);
      return 'error';
    }
    held.clear();
    await sendTriageQuestions(deps, since, now);
    await sendTicketDecisions(deps, decisions.picked);
    return 'ok';
  };
}

/** Job runner for the `digest` kind. */
function runtimeLineOf(deps: BriefRunnerDeps): { runtimeLine?: string } {
  const line = deps.runtimeLine?.();
  return line === undefined ? {} : { runtimeLine: line };
}

export function createDigestRunner(deps: BriefRunnerDeps): JobRunner {
  return async (job) => {
    const now = deps.now();
    const since = previousFire(job.lastFireAt, now, FIRST_DIGEST_LOOKBACK_MS);
    const { titles, resolved } = await readTickets(deps, since, now);
    const text = buildDigest({
      db: deps.db,
      since,
      now,
      tz: deps.tz,
      readings: latestReadings(deps.db, now),
      overflowUsd: overflowSpentSince(deps.db, since, now),
      titles,
      resolved,
      ...(deps.auditLine === undefined ? {} : { auditLine: deps.auditLine() }),
      ...runtimeLineOf(deps),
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
