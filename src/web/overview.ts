import type { DatabaseSync } from 'node:sqlite';
import { plainMessage } from '../messaging/plain-refs.js';
import { listRecentRuns } from '../store/runs.js';
import type { RecentRun } from '../store/runs.js';
import { ticketSummary } from '../store/ticket-summaries.js';
import { listRecentWriteups } from '../store/writeups.js';
import type { UsageStatus } from '../usage/pacer.js';
import type { RunSummary } from '../coordinator/supervisor.js';
import { PROTOTYPE_PROJECT_PREFIX } from './chat-privacy.js';

/**
 * BULLPEN-125: the front page for Kevin, in plain words. Nothing here carries a run id, ticket code, event kind or
 * JSON: those stay in the other routes, behind the page's "details" switch. Times are in the configured time zone
 * (Toronto). The same privacy rule as /api/runs: a prototype's text needs a session.
 */

const ENDED_RUNS_READ = 50;
const WRITEUPS_READ = 40;
const DONE_TODAY_SHOWN = 20;
const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const MS_PER_SECOND = 1_000;
const NO_TITLE = 'working on a ticket';
const USER_INPUT_CAUSE = 'user_input';
const ENDED_BAD_STATUSES = new Set(['blocked', 'finalize_failed', 'timed_out', 'setup_failed']);
const FIRST_LINE_MAX_CHARS = 200;
/** BULLPEN-141: a ticket in one of these Workbench statuses is no longer stuck, whatever its newest run says. */
const NOT_STUCK_STATUSES = new Set(['done', 'cancelled', 'review', 'ready']);

export interface RunningItem { project: string; line: string; since: string }
export interface DoneItem { project: string; text: string; link: string | undefined; when: string }
export interface NoteItem { project: string; line: string; note: string }

export interface OverviewView {
  now: RunningItem[];
  done: DoneItem[];
  waiting: NoteItem[];
  stuck: NoteItem[];
  pacer: string;
  /** BULLPEN-158: whether this viewer has a chat session, so the page asks for the chat only when it can have it. */
  signed_in: boolean;
}

export interface OverviewDeps {
  db: DatabaseSync;
  now(): Date;
  tz: string;
  activeRuns(): RunSummary[];
  usage(): UsageStatus;
  /** BULLPEN-141: a ticket's last known Workbench status. Absent, or undefined for a ticket: no filtering. */
  ticketStatus?(ticket: string): string | undefined;
}

interface Viewer { chat: boolean }

function dayKey(at: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

function clockTime(at: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(at);
}

function startedAgo(startedAt: string, now: Date): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - Date.parse(startedAt)) / MS_PER_MINUTE));
  if (Number.isNaN(minutes) || minutes < 1) return 'started just now';
  if (minutes < MINUTES_PER_HOUR) return `started ${minutes} min ago`;
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  return `started ${hours} h ${minutes % MINUTES_PER_HOUR} min ago`;
}

function visibleTo(project: string, viewer: Viewer): boolean {
  return viewer.chat || !project.startsWith(PROTOTYPE_PROJECT_PREFIX);
}

/** The ticket in a few plain words: what the dispatch recorded for the run, else the last write-up, else a stand-in. */
function titleOf(db: DatabaseSync, runId: string, ticket: string): string {
  const row = db.prepare('SELECT plain_title FROM runs WHERE id = ?').get(runId);
  const recorded = row?.['plain_title'];
  if (typeof recorded === 'string' && recorded !== '') return recorded;
  return ticketSummary(db, ticket)?.what ?? NO_TITLE;
}

function firstPlainLine(text: string): string {
  const line = plainMessage(text).split('\n')[0] ?? '';
  return line.length > FIRST_LINE_MAX_CHARS ? `${line.slice(0, FIRST_LINE_MAX_CHARS).trimEnd()}…` : line;
}

/** True when the run's latest blocked event says Kevin has to act (a question or an approval). */
function needsKevin(db: DatabaseSync, runId: string): boolean {
  const row = db.prepare("SELECT payload FROM events WHERE kind = 'blocked' AND json_extract(payload, '$.runId') = ? ORDER BY id DESC LIMIT 1").get(runId);
  if (row === undefined) return false;
  try {
    const payload: unknown = JSON.parse(String(row['payload']));
    if (typeof payload !== 'object' || payload === null) return false;
    const record = payload as Record<string, unknown>;
    return record['cause'] === USER_INPUT_CAUSE || record['awaitingSelfDeploy'] === true;
  } catch {
    return false;
  }
}

function running(deps: OverviewDeps, viewer: Viewer): RunningItem[] {
  return deps.activeRuns()
    .filter((run) => run.status === 'running' && visibleTo(run.project, viewer))
    .map((run) => ({ project: run.project, line: titleOf(deps.db, run.runId, run.ticket), since: startedAgo(run.startedAt, deps.now()) }));
}

function doneToday(deps: OverviewDeps, viewer: Viewer): DoneItem[] {
  const today = dayKey(deps.now(), deps.tz);
  return listRecentWriteups(deps.db, WRITEUPS_READ)
    .filter((writeup) => visibleTo(writeup.project, viewer) && dayKey(new Date(writeup.at), deps.tz) === today)
    .slice(0, DONE_TODAY_SHOWN)
    .map((writeup) => ({ project: writeup.project, text: writeup.text, link: writeup.link, when: clockTime(new Date(writeup.at), deps.tz) }));
}

function resolvedInWorkbench(deps: OverviewDeps, ticket: string): boolean {
  const status = deps.ticketStatus?.(ticket);
  return status !== undefined && NOT_STUCK_STATUSES.has(status);
}

/** Each ticket's newest ended run, when it ended badly and nothing newer (a done run, a running one) replaced it. */
function openProblems(deps: OverviewDeps, viewer: Viewer): RecentRun[] {
  const active = new Set(deps.activeRuns().map((run) => run.ticket));
  const seen = new Set<string>();
  const problems: RecentRun[] = [];
  for (const run of listRecentRuns(deps.db, { limit: ENDED_RUNS_READ })) {
    if (seen.has(run.ticket)) continue;
    seen.add(run.ticket);
    if (!active.has(run.ticket) && ENDED_BAD_STATUSES.has(run.status) && visibleTo(run.project, viewer) && !resolvedInWorkbench(deps, run.ticket)) problems.push(run);
  }
  return problems;
}

function noteFor(run: RecentRun, deps: OverviewDeps): NoteItem {
  const note = run.reason === undefined ? 'it stopped and needs a look' : firstPlainLine(run.reason);
  return { project: run.project, line: titleOf(deps.db, run.runId, run.ticket), note };
}

function pacerLine(usage: UsageStatus, tz: string): string {
  // BULLPEN-259: an exhausted window without a stored pause still says so.
  if (usage.pausedUntil === undefined && usage.telemetry.state === 'exhausted') return firstPlainLine(usage.telemetry.detail);
  if (usage.pausedUntil === undefined) {
    const state = usage.telemetry.state === 'degraded' ? 'Usage readings missing: running carefully, fewer at once, important work first.' : 'Working normally.';
    return usage.weekly === undefined ? state : `${state} ${firstPlainLine(usage.weekly)}`;
  }
  const until = clockTime(new Date(usage.pausedUntil * MS_PER_SECOND), tz);
  const why = usage.pauseReason === undefined || usage.pauseReason === '' ? '' : `: ${firstPlainLine(usage.pauseReason)}`;
  return `Paused until ${until} (Toronto time)${why}.`;
}

export function overviewView(deps: OverviewDeps, viewer: Viewer): OverviewView {
  const problems = openProblems(deps, viewer);
  const waiting = problems.filter((run) => needsKevin(deps.db, run.runId)).map((run) => noteFor(run, deps));
  const stuck = problems.filter((run) => !needsKevin(deps.db, run.runId)).map((run) => noteFor(run, deps));
  return { now: running(deps, viewer), done: doneToday(deps, viewer), waiting, stuck, pacer: pacerLine(deps.usage(), deps.tz), signed_in: viewer.chat };
}
