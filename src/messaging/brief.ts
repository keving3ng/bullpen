import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { KEG_MINTER_NAME } from '../clients/keg.js';
import type { Bounded } from '../clients/bounded.js';
import type { KegSelfDeployRow, QuietRestart } from '../clients/keg-self-deploys.js';
import { parkedSelfDeploys } from '../coordinator/awaiting-deploy.js';
import type { ParkedSelfDeploy } from '../coordinator/awaiting-deploy.js';
import { flattenDirectiveText } from '../directive-notice.js';
import { pendingGeneralAskCount } from '../leon/agent.js';
import { isForegroundHandoff } from '../reroute/label.js';
import { openHandoffs } from '../store/handoffs.js';
import { askNoticeRef, MAX_BRIEF_DECISIONS, openTicketAsks, sameBlocker } from '../leon/ticket-decisions.js';
import type { TicketAsk } from '../leon/ticket-decisions.js';
import { recommendedLabels } from '../leon/recommended-option.js';
import { dailyBrief, singleQuestion } from './kevin-format.js';
import type { TicketState } from '../clients/workbench.js';
import { askButtons } from './ask-buttons.js';
import { logCounts, LOG_VIEW_MS, QUEUE_LOG_DATA, queueView, dailyUpdatePostedAt, deliveredNewsThrough } from './decision-queue.js';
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
import { didNotGoOut, selfDeployTroubleLine } from './self-deploy-lines.js';
import { APPROVAL_WINDOW_MS, approvalRate, approvalRateLine, recordSelfDeploys } from '../release/approval-rate.js';
import { sentDecision } from './decision-links.js';
import type { SentDecision } from './decision-links.js';
import { triageButtons, triageNoticeRef } from './triage-buttons.js';
import { STALE_WAIT_DAYS } from '../stale-waits.js';
import { flowLines } from '../history/flow.js';
import type { Flow } from '../history/flow.js';
import { BRIEF_WINDOW_MS, dependencyLines, DIGEST_WINDOW_MS } from '../dependencies/health.js';
import type { DependencyHealth } from '../dependencies/health.js';
import type { StaleWaitGroup } from '../stale-waits.js';
import { stuckDetail, stuckSummary } from '../stuck-work.js';
import type { StuckItem, StuckWork } from '../stuck-work.js';
import { isWithdrawnButton } from './withdrawn-buttons.js';

export const MAX_REASON_LENGTH = 80;
const MAX_AUDIT_LINE_LENGTH = 160;
const MAX_DONE_PROJECTS = 5;
const MAX_STUCK_GROUPS = 4;
const MAX_WAIT_GROUPS = 5;
const MAX_WAIT_TICKETS = 6;
const HIGH_FIVE_HOUR = 0.9;
const HIGH_WEEK = 0.8;
export const MAX_TITLE_LOOKUPS = 20;
const FIRST_BRIEF_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const FIRST_DIGEST_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const KEVIN_BLOCK_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const MS_PER_HOUR = 60 * 60 * 1000;
const PERCENT = 100;
const MS_PER_SECOND = 1_000;
const UNKNOWN_PROJECT = 'unknown';
const RELEASED_PROJECT = 'bullpen';
const RELEASE_LIVE_STAGE = 'release_live';
const UNREAD_DEPLOYS = "Bullpen's own deploys";
const UNREAD_WAITS = 'long-blocked tickets';
const UNREAD_WAIT_DATES = 'how long some tickets have been blocked';
const UNREAD_TOKENS = 'Keg access';
const UNREAD_RESTARTS = 'service restarts';
const UNREAD_READY = 'the ready count';
const UNREAD_FLOW = 'where work waits';
const UNREAD_DEPENDENCIES = 'dependency health';
const MAX_NAMED_BREAKS = 3;
const MAX_BREAK_LENGTH = 55;
const NO_TICKET_PREFIX = '#';
const BRIEF_ACTOR = 'bullpen';

export interface BriefInput {
  triageQuestions?: number;
  newsletter?: boolean;
  db: DatabaseSync;
  since: Date;
  newsSince?: Date;
  now: Date;
  tz: string;
  readings: WindowReading[];
  readyCount: number | undefined;
  held: Notice[];
  openQuestions: number;
  missingKegTokens: string[];
  selfDeploys?: KegSelfDeployRow[];
  quietRestarts?: readonly QuietRestart[];
  learnedLine?: string;
  staleWaits?: StaleWaitGroup[];
  stuckWork?: readonly StuckItem[];
  failoverLine?: string;
  decisionPlaces?: readonly DecisionPlace[];
  moreDecisions?: number;
  sentDecisions?: readonly SentDecision[];
  resolved?: ReadonlySet<string>;
  titles?: ReadonlyMap<string, string>;
  flow?: Flow;
  dependencies?: DependencyHealth;
  unread?: readonly string[];
}

export interface DigestInput {
  db: DatabaseSync;
  since: Date;
  now: Date;
  tz: string;
  readings: WindowReading[];
  overflowUsd: number;
  auditLine?: string;
  runtimeLine?: string;
  capabilityLine?: string;
  approvalLine?: string;
  titles?: ReadonlyMap<string, string>;
  resolved?: ReadonlySet<string>;
  flow?: Flow;
  dependencies?: DependencyHealth;
  decisionsFollow?: boolean;
  selfDeploys?: KegSelfDeployRow[];
  unread?: readonly string[];
}

interface BlockedItem {
  ticket: string;
  blocker: PlainBlocker;
}

interface ProjectStats {
  done: string[];
  blocked: BlockedItem[];
}

interface WindowStats {
  ran: boolean;
  projects: Map<string, ProjectStats>;
  usageReadings: WindowReading[];
  titles: Map<string, string>;
}

interface EventRow {
  ts: string;
  kind: string;
  project: string | null;
  ticket: string | null;
  payload: string;
}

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

interface PendingState {
  project: string;
  ticket: string;
  blocker: PlainBlocker;
}

function stateKey(row: EventRow, index: number): string {
  return row.ticket === null ? `#${index}` : JSON.stringify([row.project ?? '', row.ticket]);
}

function blockerOf(row: EventRow, payload: Record<string, unknown>): PlainBlocker {
  if (row.kind === 'stuck') return STUCK_BLOCKER;
  return plainBlocker(stringField(payload, 'reason') ?? '', stringField(payload, 'cause'));
}

function recordReleased(stats: WindowStats, pending: Map<string, PendingState>, payload: Record<string, unknown>): void {
  const closed = payload['closed'];
  if (payload['stage'] !== RELEASE_LIVE_STAGE || !Array.isArray(closed)) return;
  const done = projectStats(stats, RELEASED_PROJECT).done;
  for (const id of closed) {
    const ticket = flatten(String(id), MAX_REASON_LENGTH);
    pending.delete(JSON.stringify([RELEASED_PROJECT, ticket]));
    if (!done.includes(ticket)) done.push(ticket);
  }
}

function gatherStats(db: DatabaseSync, since: Date, now: Date): WindowStats {
  const stats: WindowStats = { ran: false, projects: new Map(), usageReadings: [], titles: new Map() };
  const rows = db
    .prepare(
      "SELECT ts, kind, project, ticket, payload FROM events WHERE ts > ? AND ts <= ? AND kind IN ('run_start', 'done', 'blocked', 'stuck', 'usage', 'deploy') ORDER BY id",
    )
    .all(since.toISOString(), now.toISOString()) as unknown as EventRow[];
  const pending = new Map<string, PendingState>();
  rows.forEach((row, index) => {
    if (row.kind === 'run_start') stats.ran = true;
    const payload = payloadOf(row);
    if (row.kind === 'deploy') return recordReleased(stats, pending, payload);
    if (row.kind === 'usage') stats.usageReadings.push(...readingsFromRateLimitInfo(payload, 'coordinator', row.ts));
    const project = flatten(row.project ?? UNKNOWN_PROJECT, MAX_REASON_LENGTH);
    const ticket = row.ticket === null ? `${NO_TICKET_PREFIX}${index}` : flatten(row.ticket, MAX_REASON_LENGTH);
    const title = stringField(payload, 'title');
    if (title !== undefined && row.ticket !== null) stats.titles.set(ticket, title);
    const key = stateKey(row, index);
    if (row.kind === 'run_start') pending.delete(key);
    if (row.kind === 'done') {
      pending.delete(key);
      const done = projectStats(stats, project).done;
      if (!done.includes(ticket)) done.push(ticket);
    }
    if (payload['cause'] === 'results' || payload['shipsOnRelease'] === true) pending.delete(key);
    else if (row.kind === 'blocked' || row.kind === 'stuck') {
      pending.delete(key);
      pending.set(key, { project, ticket, blocker: blockerOf(row, payload) });
    }
  });
  for (const state of pending.values()) projectStats(stats, state.project).blocked.push({ ticket: state.ticket, blocker: state.blocker });
  return stats;
}

type TitleOf = (ticket: string) => string | undefined;

function titleSource(db: DatabaseSync, stats: readonly WindowStats[], extra: ReadonlyMap<string, string> | undefined): TitleOf {
  return (ticket) => {
    const title = stats.map((one) => one.titles.get(ticket)).find((found) => found !== undefined) ?? extra?.get(ticket) ?? ticketSummary(db, ticket)?.what;
    return title === undefined ? undefined : workName(title);
  };
}

function actionName(ticket: string, titleOf: TitleOf): string {
  return titleOf(ticket) ?? 'an untitled ticket';
}

function bullet(text: string): string {
  return `- ${text}`;
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

function hoursSince(iso: string, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - Date.parse(iso)) / MS_PER_HOUR));
}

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

function kevinBlockedLine(group: BlockedGroup, titleOf: TitleOf): string {
  const names = group.tickets.map((ticket) => actionName(ticket, titleOf));
  if (names.length === 1) return bullet(`${group.project}: ${names[0] ?? ''} is ${group.blocker.phrase}.`);
  return bullet(`${group.project}: ${names.length} tickets are ${group.blocker.phrase}: ${namedList(names, 0, names.length)}.`);
}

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

interface Need {
  line: string;
  items: number;
  name?: string;
}

function need(line: string | undefined, items = 1, name?: string): Need | undefined {
  if (line === undefined) return undefined;
  return name === undefined ? { line, items } : { line, items, name };
}

function needs(list: Array<Need | undefined>): Need[] {
  return list.filter((item): item is Need => item !== undefined);
}

function opening(name: string, list: readonly Need[]): string {
  const count = list.reduce((sum, item) => sum + item.items, 0);
  if (count === 0) return `${name}: nothing needs you.`;
  return `${name}: ${count} ${plural(count, 'thing needs', 'things need')} you.`;
}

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

function readingFor(readings: WindowReading[], window: WindowReading['window']): WindowReading | undefined {
  return readings.find((reading) => reading.window === window);
}

function weeklyPaceNews({ db, readings, now }: BriefInput): string | undefined {
  const sprint = isSprintNow(db, now);
  const line = isWeeklyPaceTight(readings, now, sprint) ? weeklyPaceLine(readings, now, sprint) : undefined;
  return line === undefined ? undefined : bullet(line);
}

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

const MAX_HELD_LINE_LENGTH = 160;
const MAX_HELD_SHOWN = 3;

const TICKET_CODE = /\b[A-Z][A-Z0-9]*-\d+\b/g;
const TICKET_HEADING = /^[A-Z][A-Z0-9]*-\d+(?=$| · |; )/;
const FAILED_RELEASE = /^release:(?:failed:|stuck:|live-record:|unknown:(?!blocked:|untrusted:))/;

function alertText(text: string, titleOf: TitleOf): string {
  return text.replace(TICKET_CODE, (code) => {
    const title = titleOf(code);
    return title === undefined ? 'a ticket' : `'${title}'`;
  });
}

function heldLines(held: Notice[], titleOf: TitleOf): string[] {
  const texts = [...new Set(held.map((notice) => flatten(alertText(notice.text, titleOf), MAX_HELD_LINE_LENGTH)))];
  const lines = texts.slice(0, MAX_HELD_SHOWN).map((text) => bullet(`Alert held overnight: ${text}`));
  const more = texts.length - MAX_HELD_SHOWN;
  if (more > 0) lines.push(bullet(`and ${more} more held ${plural(more, 'alert', 'alerts')}; ask Leon for them.`));
  return lines;
}

function namedTickets(stats: WindowStats, parked: readonly ParkedSelfDeploy[]): Set<string> {
  const named = parkedTickets(parked);
  for (const data of stats.projects.values()) {
    for (const ticket of data.done) named.add(ticket);
    for (const item of data.blocked) named.add(item.ticket);
  }
  return named;
}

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

function decisionNeed(counts: DecisionCounts): Need | undefined {
  if (counts.already.length > 0) return withSentDecisions(counts);
  const total = counts.places.length + counts.more;
  if (total <= 0) return undefined;
  return { line: bullet(`Answer ${total} ticket ${plural(total, 'decision', 'decisions')}; ${unsentPart(counts)}.`), items: total };
}

function foregroundTickets(db: DatabaseSync): string[] {
  return openHandoffs(db).map((handoff) => handoff.ticket);
}

function standingStats(db: DatabaseSync, now: Date): WindowStats {
  return gatherStats(db, new Date(now.getTime() - KEVIN_BLOCK_LOOKBACK_MS), now);
}

export function standingKevinBlocks(db: DatabaseSync, now: Date): string[] {
  return groupBlocked(standingStats(db, now), true, new Set(foregroundTickets(db))).flatMap((group) => group.tickets);
}

function ticketNeeds(db: DatabaseSync, standing: WindowStats, parked: readonly ParkedSelfDeploy[], resolved: ReadonlySet<string> | undefined, now: Date, titleOf: TitleOf): Need[] {
  const skip = new Set([...parkedTickets(parked), ...(resolved ?? []), ...foregroundTickets(db)]);
  const blocked = groupBlocked(standing, true, skip).map((group) => need(kevinBlockedLine(group, titleOf), group.tickets.length, blockedName(group, titleOf)));
  const deploys = parked.length === 1 ? 'a deploy to approve' : `${parked.length} deploys to approve`;
  return needs([need(parkedLine(parked, now, titleOf), parked.length, deploys), ...blocked]);
}

interface ReportBase {
  stats: WindowStats;
  titleOf: TitleOf;
  parked: ParkedSelfDeploy[];
  wanted: Need[];
}

function triageCountOf(input: BriefInput): number {
  return input.triageQuestions ?? unsentTriageQuestions(input.db, input.since, input.now).length;
}

const MAX_NAMED_DOCUMENTS = 3;

function newsFrom(input: BriefInput): string {
  return (input.newsSince ?? input.since).toISOString();
}

function publishedTitles(input: BriefInput): string[] {
  return input.db.prepare('SELECT title FROM published_documents WHERE published_at > ? AND published_at <= ? ORDER BY published_at, rowid')
    .all(newsFrom(input), input.now.toISOString())
    .map((row) => workName(flatten(String(row['title']), MAX_REASON_LENGTH)));
}

function publishedPart(input: BriefInput): string | undefined {
  const titles = publishedTitles(input);
  return titles.length === 0 ? undefined : `${titles.length} ${plural(titles.length, 'document', 'documents')}: ${namedList(titles, 0, MAX_NAMED_DOCUMENTS)}.`;
}

function breakName(text: string): string {
  const paragraphs = text.split('\n\n');
  const body = paragraphs.length > 1 && TICKET_HEADING.test(paragraphs[0] ?? '') ? paragraphs.slice(1).join('\n') : text;
  const headline = (body.split('\n')[0] ?? '').replace(/^⚠\s*/u, '').replace(TICKET_CODE, 'a ticket');
  return flatten(headline.split(/(?:: |\. )/)[0] ?? '', MAX_BREAK_LENGTH).replace(/[.:;,]+$/, '');
}

interface Breaks {
  line: string | undefined;
  releaseFailed: boolean;
}

function breaksOf(input: BriefInput): Breaks {
  const rows = input.db.prepare("SELECT ref, text, tickets FROM decision_queue WHERE (kind = 'exception' OR ref LIKE 'release:%') AND ts > ? AND ts <= ? ORDER BY id DESC")
    .all(newsFrom(input), input.now.toISOString())
    .filter((row) => !String(row['ref']).startsWith('release:') || FAILED_RELEASE.test(String(row['ref'])));
  const releaseFailed = rows.some((row) => String(row['ref']).startsWith('release:failed:'));
  if (rows.length === 0) return { line: undefined, releaseFailed };
  const names = [...new Set(rows.map((row) => breakName(String(row['text']))))];
  const shown = names.slice(0, MAX_NAMED_BREAKS).join('; ');
  const more = names.length - MAX_NAMED_BREAKS;
  return { line: more > 0 ? `${shown}; and ${more} more.` : `${shown}.`, releaseFailed };
}

function unreadPart(unread: readonly string[] | undefined): string | undefined {
  return unread === undefined || unread.length === 0 ? undefined : `${namedList(unread, 0, unread.length)}.`;
}

function newsLines(input: BriefInput): string[] {
  const published = publishedPart(input);
  const exceptions = breaksOf(input).line;
  const unread = unreadPart(input.unread);
  return compact([
    exceptions === undefined ? undefined : `Broke: ${exceptions}`,
    unread === undefined ? undefined : `Could not check: ${unread}`,
    published === undefined ? undefined : `Published: ${published}`,
  ]);
}

function briefBase(input: BriefInput): ReportBase {
  const stats = gatherStats(input.db, input.since, input.now);
  const standing = standingStats(input.db, input.now);
  const titleOf = titleSource(input.db, [stats, standing], input.titles);
  const parked = parkedSelfDeploys(input.db);
  const tess = triageCountOf(input);
  const wanted = needs([
    ...ticketNeeds(input.db, standing, parked, input.resolved, input.now, titleOf),
    decisionNeed(decisionCountsOf(input)),
    countNeed(tess, 'Answer Tess\'s question about a new ticket; it is sent below.', (n) => `Answer Tess's ${n} questions about new tickets; they are sent below.`),
    countNeed(input.openQuestions, 'Leon is waiting for your reply to a question.', (n) => `Leon is waiting for your replies to ${n} questions.`),
    need(missingTokenLine(input.missingKegTokens), 1, `a Keg token for ${namedList(input.missingKegTokens.map((service) => flatten(service, MAX_REASON_LENGTH)), 0, input.missingKegTokens.length)}`),
  ]);
  return { stats, titleOf, parked, wanted };
}

const HELD_STAGE = 'release_held';
const MAX_NAMED_HELD = 3;
const MAX_HELD_TITLE_LENGTH = 45;

const HeldPayload = z.object({ held: z.array(z.string()), heldTitles: z.array(z.string()).default([]), nothingShips: z.boolean().default(false) });

function reworkLines(input: BriefInput): string[] {
  const rows = input.db.prepare("SELECT payload FROM events WHERE kind = 'deploy' AND json_extract(payload, '$.stage') = ? AND ts > ? AND ts <= ? ORDER BY id")
    .all(HELD_STAGE, newsFrom(input), input.now.toISOString());
  const held = new Map<string, string | undefined>();
  let nothingShips = false;
  for (const row of rows) {
    const parsed = HeldPayload.safeParse(JSON.parse(String(row['payload'])));
    if (!parsed.success) continue;
    parsed.data.held.forEach((id, index) => held.set(id, parsed.data.heldTitles[index] || undefined));
    nothingShips = parsed.data.nothingShips;
  }
  if (held.size === 0) return [];
  const titles = [...held.values()].filter((title) => title !== undefined).slice(0, MAX_NAMED_HELD).map((title) => `“${flatten(title, MAX_HELD_TITLE_LENGTH)}”`);
  const more = held.size - titles.length;
  const named = titles.length === 0 ? `${held.size} ${plural(held.size, 'change', 'changes')}` : `${titles.join(', ')}${more === 0 ? '' : ` and ${more} more`}`;
  const sentBack = `The release review sent ${named} back for rework.`;
  return nothingShips ? [sentBack, 'Nothing else can ship until something new is merged.'] : [sentBack];
}

function quietRestartLine(input: BriefInput): string | undefined {
  const oldestFirst = [...(input.quietRestarts ?? [])].sort((a, b) => a.atMs - b.atMs);
  const services = [...new Set(oldestFirst.map((restart) => flatten(restart.service, MAX_REASON_LENGTH)))];
  return services.length === 0 ? undefined : `Restarted on their own and recovered: ${services.join(', ')}.`;
}

function handoffLine(db: DatabaseSync): string | undefined {
  const count = openHandoffs(db).length;
  return count === 0 ? undefined : `${tickets(count)} ${plural(count, 'waits', 'wait')} for your laptop agent. Send /handoffs for the ${plural(count, 'brief', 'briefs')}.`;
}

function updateLines(input: BriefInput): string[] {
  return compact([...reworkLines(input), quietRestartLine(input), handoffLine(input.db)]);
}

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
    ...staleWaitSection(input.staleWaits),
    ...stuckDetail(input.stuckWork ?? [], input.now, titleOf),
    ...newsLines(input),
    ...updateLines(input).map(bullet),
    ...(input.flow === undefined ? [] : flowLines(input.flow)),
    ...(input.dependencies === undefined ? [] : dependencyLines(input.dependencies, input.tz)),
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

function peakReading(readings: WindowReading[], window: WindowReading['window']): WindowReading | undefined {
  const values = readings.filter((reading) => reading.window === window);
  if (values.length === 0) return undefined;
  return values.reduce((top, reading) => (reading.utilization > top.utilization ? reading : top));
}

function highPeakLine(readings: WindowReading[]): string | undefined {
  const peaks = compact([peakReading(readings, 'five_hour'), peakReading(readings, 'seven_day')].map((reading) => {
    if (reading === undefined) return undefined;
    const high = reading.window === 'five_hour' ? HIGH_FIVE_HOUR : HIGH_WEEK;
    if (reading.utilization < high) return undefined;
    return `${percent(reading.utilization)}% of the ${reading.window === 'five_hour' ? '5-hour' : 'weekly'} limit`;
  }));
  return peaks.length === 0 ? undefined : bullet(`Usage peaked at ${peaks.join(' and ')}.`);
}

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
  return { stats, titleOf, parked, wanted: ticketNeeds(input.db, standing, parked, input.resolved, input.now, titleOf) };
}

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
    input.unread === undefined || input.unread.length === 0 ? undefined : `Could not check: ${unreadPart(input.unread)}`,
    ...(input.flow === undefined ? [] : flowLines(input.flow)),
    ...(input.dependencies === undefined ? [] : dependencyLines(input.dependencies, input.tz)),
    ...fyiSection([input.approvalLine === undefined ? undefined : bullet(input.approvalLine), highPeakLine([...stats.usageReadings, ...input.readings]), overflowLine(input.overflowUsd), selfDeployTrouble(input.selfDeploys ?? []), ...mutedPushLines(input.db, input.since, input.now), auditLine, input.runtimeLine === undefined ? undefined : bullet(input.runtimeLine), input.capabilityLine === undefined ? undefined : bullet(input.capabilityLine)]),
  ]).join('\n');
}

const MAX_SUMMARY_PROJECTS = 3;
const DETAILS_HINT = 'Reply "details" (or ask about any part) for more.';
const DETAILS_SUFFIX = ' (details in Workbench)';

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
  name: string;
  period: string;
  when: string;
  base: ReportBase;
  trouble: Array<string | undefined>;
  extra?: Array<string | undefined>;
  decisionsFollow?: boolean;
  unread?: string | undefined;
}

function bigPicture(picture: Picture): string {
  const { count, projects } = finishedCount(picture.base.stats);
  const trouble = compact(picture.trouble);
  const extra = compact(picture.extra ?? []);
  const quiet = count === 0 && trouble.length === 0 && extra.length === 0 && picture.unread === undefined;
  const calm = picture.base.stats.ran || picture.base.stats.projects.size > 0 ? 'nothing shipped, nothing broke' : 'nothing recorded';
  const finished = count === 0
    ? `${picture.name}: nothing finished ${picture.when}.`
    : `${picture.name}: ${tickets(count)} finished ${picture.when}, in ${namedList(projects, 0, MAX_SUMMARY_PROJECTS)}.`;
  const wanted = picture.base.wanted;
  const items = wanted.reduce((sum, item) => sum + item.items, 0);
  const needsLine = items === 0 ? (quiet || picture.decisionsFollow === true ? undefined : 'Nothing needs you.') : `${items} ${plural(items, 'thing needs', 'things need')} you:`;
  return compact([
    quiet ? `${picture.name}. Quiet ${picture.period}: ${calm}.` : finished,
    trouble.length === 0 ? undefined : `Trouble: ${namedList(trouble, 0, trouble.length)}.`,
    picture.unread === undefined ? undefined : `Could not check: ${picture.unread}`,
    ...extra,
    needsLine,
    ...wanted.map((item) => item.line),
    quiet ? undefined : DETAILS_HINT,
  ]).join('\n');
}

function staleWaitPart(groups: readonly StaleWaitGroup[] | undefined): string | undefined {
  const count = (groups ?? []).reduce((sum, group) => sum + group.tickets.length - group.undated, 0);
  return count === 0 ? undefined : `${tickets(count)} blocked over ${STALE_WAIT_DAYS} days or past a check`;
}

function deployPart(rows: readonly KegSelfDeployRow[] | undefined, alreadyNamed: boolean): string | undefined {
  const unnamed = alreadyNamed ? (rows ?? []).filter((row) => !didNotGoOut(row)) : (rows ?? []);
  return selfDeployTroubleLine(unnamed) === undefined ? undefined : "one of Bullpen's own deploys went wrong";
}

function usagePart(input: BriefInput, stats: WindowStats): string | undefined {
  if (highUsageLine(input.readings, input.tz) !== undefined || weeklyPaceNews(input) !== undefined) return 'usage near its limit';
  return highPeakLine(stats.usageReadings) === undefined ? undefined : 'usage peaked near its limit';
}

function describeGroup(group: StaleWaitGroup): string {
  return `${group.tickets.length} on ${group.cause}, ${group.missingOwner ? 'no owner named' : `owner ${group.owner}`}`;
}

function waitingTickets(ids: readonly string[]): string {
  const shown = ids.slice(0, MAX_WAIT_TICKETS).map((id) => flatten(id, MAX_REASON_LENGTH)).join(', ');
  return ids.length > MAX_WAIT_TICKETS ? `${shown} and ${ids.length - MAX_WAIT_TICKETS} more` : shown;
}

function staleWaitDetail(group: StaleWaitGroup): string {
  return bullet(compact([
    describeGroup(group),
    group.oldestDays === undefined ? 'age unknown' : `oldest ${group.oldestDays} ${plural(group.oldestDays, 'day', 'days')}`,
    waitingTickets(group.tickets),
    group.overdue.length === 0 ? undefined : `check overdue: ${waitingTickets(group.overdue)}`,
    group.nextAction === '' ? `${group.oldestTicket} names no next action` : `${group.oldestTicket} next: ${flatten(group.nextAction, MAX_REASON_LENGTH)}`,
    group.lastEvidence === '' ? 'no reason recorded' : `last: ${flatten(group.lastEvidence, MAX_REASON_LENGTH)}`,
  ]).join('; '));
}

function staleWaitSection(groups: readonly StaleWaitGroup[] | undefined): string[] {
  if (groups === undefined || groups.length === 0) return [];
  const rest = groups.slice(MAX_WAIT_GROUPS).reduce((sum, group) => sum + group.tickets.length, 0);
  return [
    'Long waits:',
    ...groups.slice(0, MAX_WAIT_GROUPS).map(staleWaitDetail),
    ...(rest === 0 ? [] : [bullet(`and ${tickets(rest)} more; Workbench has the details.`)]),
  ];
}

function countPart(count: number, one: string, many: string): string | undefined {
  return count === 0 ? undefined : count === 1 ? one : many;
}

export function buildBrief(input: BriefInput): string {
  const base = briefBase(input);
  const alerts = new Set(input.held.map((notice) => notice.text)).size;
  const triage = latestStuckCount(input.db, input.now);
  const breaks = breaksOf(input);
  const trouble = compact([
    deployPart(input.selfDeploys, breaks.releaseFailed),
    countPart(alerts, '1 alert overnight', `${alerts} alerts overnight`),
    usagePart(input, base.stats),
    countPart(triage, 'triage stuck on 1 ticket', `triage stuck on ${triage} tickets`),
    stuckPart(base.stats, base.parked),
    staleWaitPart(input.staleWaits),
  ]);
  const { count, projects } = finishedCount(base.stats);
  const actions = base.wanted.filter((item) => item.name !== undefined);
  const unqueued = input.newsletter === true ? (input.sentDecisions ?? []).length + input.openQuestions : undefined;
  const questions = unqueued ?? base.wanted.filter((item) => item.name === undefined).reduce((sum, item) => sum + item.items, 0);
  const asked = triageCountOf(input) + decisionCountsOf(input).places.filter((place) => place === 'sent').length;
  const published = publishedPart(input);
  const unread = unreadPart(input.unread);
  const stuck = stuckSummary(input.stuckWork ?? [], input.now);
  return dailyBrief({
    ...(stuck === undefined ? {} : { stuck }),
    ...(published === undefined ? {} : { published }),
    ...(breaks.line === undefined ? {} : { exceptions: breaks.line }),
    ...(unread === undefined ? {} : { unread }),
    finished: count === 0 ? 'nothing finished' : `${tickets(count)} finished, mostly in ${namedList(projects, 0, MAX_SUMMARY_PROJECTS)}`,
    ...(trouble.length === 0 ? {} : { problem: `${namedList(trouble, 0, trouble.length)}.` }),
    ...(actions[0]?.name === undefined ? {} : { firstAction: actions[0].name }),
    otherActions: actions.reduce((sum, item) => sum + item.items, 0) - (actions[0]?.items ?? 0),
    questions,
    questionsFollow: input.newsletter !== true && questions > 0 && asked >= questions,
    updates: updateLines(input),
  });
}

function logButtons(db: DatabaseSync, now: Date): NoticeButton[] {
  return logCounts(db, now).lastWeek === 0 ? [] : [{ label: 'Log', data: QUEUE_LOG_DATA }];
}

export function buildDigest(input: DigestInput): string {
  const base = digestBase(input);
  return bigPicture({
    name: 'Weekly digest',
    period: 'week',
    when: 'this week',
    base,
    unread: unreadPart(input.unread),
    trouble: [deployPart(input.selfDeploys, false), stuckPart(base.stats, base.parked), highPeakLine([...base.stats.usageReadings, ...input.readings]) === undefined ? undefined : 'usage peaked near its limit'],
    extra: [input.overflowUsd > 0 ? `Backup billing (API credit and OpenRouter) cost $${input.overflowUsd.toFixed(2)}.` : undefined, input.approvalLine],
    ...(input.decisionsFollow === true ? { decisionsFollow: true } : {}),
  });
}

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
  newsletter?: boolean;
  tz: string;
  now: () => Date;
  readyCount: () => Promise<number>;
  missingKegTokens: () => Promise<string[]>;
  auditLine?: () => string | undefined;
  runtimeLine?: () => string | undefined;
  capabilityLine?: () => string | undefined;
  learnedLine?: () => string | undefined;
  staleWaits?: () => Promise<StaleWaitGroup[]>;
  stuckWork?: (now: Date) => Promise<StuckWork>;
  failoverLine?: () => string;
  selfDeploys?: (sinceIso: string) => Promise<Bounded<KegSelfDeployRow>>;
  quietRestarts?: () => Promise<QuietRestart[]>;
  ticketState?: (id: string) => Promise<TicketState>;
  flow?: () => Promise<Flow | undefined>;
  dependencies?: (now: Date, windowMs: number) => DependencyHealth;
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

async function readyCountOrUndefined(deps: BriefRunnerDeps, unread: string[]): Promise<number | undefined> {
  try {
    return await deps.readyCount();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: BRIEF_ACTOR, kind: 'error', payload: { stage: 'brief_ready_count', message } });
    unread.push(UNREAD_READY);
    return undefined;
  }
}

async function headingFor(deps: BriefRunnerDeps, id: string): Promise<TicketHeading> {
  if (deps.ticketState === undefined) return { id };
  try {
    return { id, title: (await deps.ticketState(id)).ticket.title };
  } catch {
    return { id };
  }
}

async function staleWaitsOrUndefined(deps: BriefRunnerDeps, unread: string[]): Promise<StaleWaitGroup[] | undefined> {
  if (deps.staleWaits === undefined) return undefined;
  try {
    const groups = await deps.staleWaits();
    if (groups.some((group) => group.undated > 0)) unread.push(UNREAD_WAIT_DATES);
    return groups;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: BRIEF_ACTOR, kind: 'error', payload: { stage: 'brief_stale_waits', message } });
    unread.push(UNREAD_WAITS);
    return undefined;
  }
}

async function stuckWorkOrEmpty(deps: BriefRunnerDeps, now: Date, unread: string[]): Promise<{ stuckWork?: readonly StuckItem[] }> {
  if (deps.stuckWork === undefined) return {};
  const { items, notShown, failures } = await deps.stuckWork(now);
  if (notShown.length > 0) {
    const oldest = notShown.map(({ since }) => since).sort()[0];
    appendEvent(deps.db, deps.redactor, { actor: BRIEF_ACTOR, kind: 'warn', payload: { stage: 'brief_not_sent_yet', count: notShown.length, oldest } });
  }
  for (const { source, error } of failures) {
    logSendFailure(deps, 'brief_stuck_work', error);
    unread.push(source);
  }
  return { stuckWork: items };
}

async function flowOrEmpty(deps: BriefRunnerDeps, unread: string[]): Promise<{ flow?: Flow }> {
  if (deps.flow === undefined) return {};
  try {
    const flow = await deps.flow();
    if (flow !== undefined) return { flow };
    unread.push(UNREAD_FLOW);
    return {};
  } catch (error) {
    logSendFailure(deps, 'brief_flow', error);
    unread.push(UNREAD_FLOW);
    return {};
  }
}

function dependenciesOrEmpty(deps: BriefRunnerDeps, now: Date, windowMs: number, unread: string[]): { dependencies?: DependencyHealth } {
  try {
    const dependencies = deps.dependencies?.(now, windowMs);
    return dependencies === undefined ? {} : { dependencies };
  } catch (error) {
    logSendFailure(deps, 'brief_dependencies', error);
    unread.push(UNREAD_DEPENDENCIES);
    return {};
  }
}

async function missingKegTokensOrEmpty(deps: BriefRunnerDeps, unread: string[]): Promise<string[]> {
  try {
    return await deps.missingKegTokens();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: BRIEF_ACTOR, kind: 'error', payload: { stage: 'brief_keg_tokens', message } });
    unread.push(UNREAD_TOKENS);
    return [];
  }
}

async function selfDeploysOrUndefined(deps: BriefRunnerDeps, now: Date, windowMs: number, unread: string[] = []): Promise<KegSelfDeployRow[] | undefined> {
  if (deps.selfDeploys === undefined) return undefined;
  try {
    const { items: rows, cutAt } = await deps.selfDeploys(new Date(now.getTime() - windowMs).toISOString());
    recordSelfDeploys(deps.db, rows);
    if (cutAt !== undefined) unread.push(`${UNREAD_DEPLOYS} before the newest ${cutAt}`);
    return rows;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: BRIEF_ACTOR, kind: 'error', payload: { stage: 'brief_self_deploys', message } });
    unread.push(UNREAD_DEPLOYS);
    return undefined;
  }
}

async function unshownQuietRestarts(deps: BriefRunnerDeps, undeliveredSince: Date | undefined, unread: string[]): Promise<QuietRestart[]> {
  try {
    const listed = (await deps.quietRestarts?.()) ?? [];
    const lastShown = Number(deps.db.prepare('SELECT last_shown FROM brief_quiet_restarts WHERE id = 1').get()?.['last_shown'] ?? 0);
    return listed.filter((restart) => restart.id > lastShown || (undeliveredSince !== undefined && restart.atMs > undeliveredSince.getTime()));
  } catch (error) {
    logSendFailure(deps, 'brief_quiet_restarts', error);
    unread.push(UNREAD_RESTARTS);
    return [];
  }
}

function markQuietRestartsShown(db: DatabaseSync, shown: readonly QuietRestart[]): void {
  if (shown.length === 0) return;
  db.prepare('INSERT INTO brief_quiet_restarts (id, last_shown) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_shown = excluded.last_shown')
    .run(Math.max(...shown.map((restart) => restart.id)));
}

function logSendFailure(deps: BriefRunnerDeps, stage: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  appendEvent(deps.db, deps.redactor, { actor: BRIEF_ACTOR, kind: 'error', payload: { stage, message } });
}

const QUESTION_LOOKBACK_MS = 2 * 24 * 60 * 60 * 1000;
const SHOWN_RESULTS: readonly NotifyResult[] = ['sent', 'queued', 'waiting', 'updated'];

async function sendTriageQuestions(deps: BriefRunnerDeps, since: Date, now: Date): Promise<void> {
  for (const question of unsentTriageQuestions(deps.db, since, now)) await sendTriageQuestion(deps, question);
}

function unsentTriageQuestions(db: DatabaseSync, since: Date, now: Date): BlockedQuestion[] {
  const lookback = new Date(Math.min(since.getTime(), now.getTime() - QUESTION_LOOKBACK_MS));
  return latestQuestionPerTicket(blockedQuestionsSince(db, lookback, now))
    .filter((question) => !questionAlreadyShown(db, question) && !isWithdrawnButton(db, `triage:${question.eventId}:0`));
}

async function sendTriageQuestion(deps: BriefRunnerDeps, question: BlockedQuestion): Promise<void> {
  try {
    const result = await deps.notifier.notify({ kind: 'question', text: question.recommended === undefined ? question.question : singleQuestion({ question: question.question, option: question.recommended.option, reason: question.recommended.reason }), ref: triageNoticeRef(question.eventId), buttons: triageButtons(question), tickets: [await headingFor(deps, question.ticket)] });
    if (SHOWN_RESULTS.includes(result)) appendEvent(deps.db, deps.redactor, { actor: BRIEF_ACTOR, kind: QUESTION_SHOWN_KIND, ticket: question.ticket, payload: { key: questionKey(question) } });
  } catch (error) {
    logSendFailure(deps, 'brief_triage_question_send', error);
  }
}

async function stillWaiting(deps: BriefRunnerDeps, ask: TicketAsk): Promise<boolean> {
  if (deps.ticketState === undefined) return true;
  try {
    const state = await deps.ticketState(ask.ticket);
    return state.ticket.status === 'blocked' && !isForegroundHandoff(state.ticket) && sameBlocker(state, ask.blockerReason, deps.redactor);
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

interface TicketReads {
  titles: Map<string, string>;
  resolved: Set<string>;
}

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

function reportRef(kind: ReportKind, fireAt: Date): string {
  return `${kind}:${fireAt.toISOString()}`;
}

export function createBriefRunner(deps: BriefRunnerDeps): JobRunner {
  return async (job, fireAt) => {
    if (alreadyReported(deps, 'brief', fireAt)) return 'ok';
    const ref = reportRef('brief', fireAt);
    const now = dailyUpdatePostedAt(deps.db, ref) ?? deps.now();
    const since = reportWindowStart(deps, 'brief', job, now, FIRST_BRIEF_LOOKBACK_MS);
    const delivered = deliveredNewsThrough(deps.db);
    const undeliveredSince = delivered !== undefined && delivered < since ? delivered : undefined;
    const unread: string[] = [];
    const selfDeploys = await selfDeploysOrUndefined(deps, now, now.getTime() - since.getTime(), unread);
    const quietRestarts = await unshownQuietRestarts(deps, undeliveredSince, unread);
    const decisions = await openDecisions(deps, now);
    const { titles, resolved } = await readTickets(deps, since, now);
    const readyCount = await readyCountOrUndefined(deps, unread);
    const missingKegTokens = await missingKegTokensOrEmpty(deps, unread);
    const staleWaits = await staleWaitsOrUndefined(deps, unread);
    const stuckWork = await stuckWorkOrEmpty(deps, now, unread);
    const flow = await flowOrEmpty(deps, unread);
    const dependencies = dependenciesOrEmpty(deps, now, BRIEF_WINDOW_MS, unread);
    const held = deps.notifier.takeHeld();
    const buttons = logButtons(deps.db, now);
    const input: BriefInput = {
      db: deps.db,
      since,
      ...(undeliveredSince === undefined ? {} : { newsSince: undeliveredSince }),
      now,
      tz: deps.tz,
      readings: withDailyPace(deps.db, latestReadings(deps.db, now), now, deps.tz),
      readyCount,
      held: held.notices,
      openQuestions: pendingGeneralAskCount(deps.db),
      missingKegTokens,
      decisionPlaces: decisions.picked.map(() => (decisions.queued || deps.newsletter === true ? 'queue' : 'sent')),
      ...(deps.newsletter === true ? { newsletter: true } : {}),
      moreDecisions: decisions.more,
      sentDecisions: decisions.already,
      resolved,
      titles,
      ...(selfDeploys === undefined ? {} : { selfDeploys }),
      quietRestarts,
      unread,
      ...(deps.learnedLine === undefined ? {} : { learnedLine: deps.learnedLine() }),
      ...(staleWaits === undefined ? {} : { staleWaits }),
      ...stuckWork,
      ...(deps.failoverLine === undefined ? {} : { failoverLine: deps.failoverLine() }),
      ...flow,
      ...dependencies,
    };
    input.triageQuestions = triageCountOf(input);
    const predicted = buildBrief(input);
    if (!(await sendSummary(deps, { kind: 'brief', text: predicted, ref, news: { from: (undeliveredSince ?? since).toISOString(), through: now.toISOString() }, ...(buttons.length === 0 ? {} : { buttons }) }))) return 'error';
    held.clear();
    markQuietRestartsShown(deps.db, quietRestarts);
    await sendTriageQuestions(deps, since, now);
    const actual: BriefInput = { ...input, decisionPlaces: await sendTicketDecisions(deps, decisions.picked) };
    recordReport(deps.db, deps.redactor, { kind: 'brief', at: now.toISOString(), summary: predicted, detail: briefDetail(actual) });
    return 'ok';
  };
}

function runtimeLineOf(deps: BriefRunnerDeps): { runtimeLine?: string } {
  const line = deps.runtimeLine?.();
  return line === undefined ? {} : { runtimeLine: line };
}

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
    const ref = reportRef('digest', fireAt);
    const now = dailyUpdatePostedAt(deps.db, ref) ?? deps.now();
    const since = reportWindowStart(deps, 'digest', job, now, FIRST_DIGEST_LOOKBACK_MS);
    const { titles, resolved } = await readTickets(deps, since, now);
    await selfDeploysOrUndefined(deps, now, APPROVAL_WINDOW_MS);
    const unread: string[] = [];
    const selfDeploys = await selfDeploysOrUndefined(deps, now, now.getTime() - since.getTime(), unread);
    const flow = await flowOrEmpty(deps, unread);
    const dependencies = dependenciesOrEmpty(deps, now, DIGEST_WINDOW_MS, unread);
    const input: DigestInput = {
      db: deps.db,
      since,
      now,
      tz: deps.tz,
      readings: withDailyPace(deps.db, latestReadings(deps.db, now), now, deps.tz),
      overflowUsd: overflowSpentSince(deps.db, since, now),
      titles,
      resolved,
      unread,
      ...(selfDeploys === undefined ? {} : { selfDeploys }),
      ...(deps.newsletter === true && queueView(deps.db, now).waiting.length > 0 ? { decisionsFollow: true } : {}),
      ...(deps.auditLine === undefined ? {} : { auditLine: deps.auditLine() }),
      ...runtimeLineOf(deps),
      ...capabilityLineOf(deps),
      ...flow,
      ...dependencies,
      ...(deps.selfDeploys === undefined ? {} : { approvalLine: approvalRateLine(approvalRate(deps.db, now)) }),
    };
    const summary = buildDigest(input);
    if (!(await sendSummary(deps, { kind: 'digest', text: summary, ref }))) return 'error';
    recordReport(deps.db, deps.redactor, { kind: 'digest', at: now.toISOString(), summary, detail: digestDetail(input) });
    return 'ok';
  };
}
