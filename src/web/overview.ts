import type { DatabaseSync } from 'node:sqlite';
import { plainMessage } from '../messaging/plain-refs.js';
import { listLatestRunPerTicket } from '../store/runs.js';
import type { RecentRun } from '../store/runs.js';
import { ticketSummary } from '../store/ticket-summaries.js';
import { listRecentWriteups } from '../store/writeups.js';
import type { UsageStatus } from '../usage/pacer.js';
import type { RunSummary } from '../coordinator/supervisor.js';
import { PROTOTYPE_PROJECT_PREFIX } from './chat-privacy.js';

const RECENT_TICKETS = 50;
const WRITEUPS_READ = 40;
const DONE_TODAY_SHOWN = 20;
const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const MS_PER_SECOND = 1_000;
const NO_TITLE = 'working on a ticket';
const USER_INPUT_CAUSE = 'user_input';
const ENDED_BAD_STATUSES = new Set(['blocked', 'finalize_failed', 'timed_out', 'setup_failed']);
const FIRST_LINE_MAX_CHARS = 200;
const NOT_STUCK_STATUSES = new Set(['done', 'cancelled', 'review', 'ready', 'waiting_for_results']);

export interface RunningItem { project: string; line: string; since: string }
export interface DoneItem { project: string; text: string; link: string | undefined; when: string }
export interface NoteItem { project: string; line: string; note: string }

export interface OverviewView {
  now: RunningItem[];
  done: DoneItem[];
  waiting: NoteItem[];
  stuck: NoteItem[];
  pacer: string;
  signed_in: boolean;
}

export interface OverviewDeps {
  db: DatabaseSync;
  now(): Date;
  tz: string;
  activeRuns(): RunSummary[];
  usage(): UsageStatus;
  ticketStatus?(ticket: string, recent: boolean): string | undefined;
}

interface Viewer { chat: boolean }

function dayKey(at: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

function clockTime(at: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(at);
}

function weekdayClockTime(at: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(at);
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

function asksKevin(payloadText: string): boolean {
  try {
    const payload: unknown = JSON.parse(payloadText);
    if (typeof payload !== 'object' || payload === null) return false;
    const record = payload as Record<string, unknown>;
    return record['cause'] === USER_INPUT_CAUSE || record['awaitingSelfDeploy'] === true;
  } catch {
    return false;
  }
}

function runsNeedingKevin(db: DatabaseSync, runs: RecentRun[]): Set<string> {
  const rows = db
    .prepare(
      "SELECT run_id, payload FROM (SELECT id, payload, json_extract(payload, '$.runId') AS run_id FROM events WHERE kind = 'blocked') "
        + 'WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY id',
    )
    .all(JSON.stringify(runs.map((run) => run.runId)));
  const latest = new Map(rows.map((row) => [String(row['run_id']), String(row['payload'])]));
  return new Set([...latest].filter(([, payload]) => asksKevin(payload)).map(([runId]) => runId));
}

function runsAwaitingRelease(db: DatabaseSync, runs: RecentRun[]): Set<string> {
  const rows = db
    .prepare(
      "SELECT run_id, MAX(id), json_extract(payload, '$.cause') IS 'release' OR json_extract(payload, '$.shipsOnRelease') IS 1 AS awaits_release "
        + "FROM (SELECT id, payload, json_extract(payload, '$.runId') AS run_id FROM events WHERE kind = 'blocked') "
        + 'WHERE run_id IN (SELECT value FROM json_each(?)) GROUP BY run_id',
    )
    .all(JSON.stringify(runs.map((run) => run.runId)));
  return new Set(rows.filter((row) => row['awaits_release'] === 1).map((row) => String(row['run_id'])));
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

function stillOpen(deps: OverviewDeps, ticket: string, recent: boolean): boolean {
  const status = deps.ticketStatus?.(ticket, recent);
  return status === undefined ? recent : !NOT_STUCK_STATUSES.has(status);
}

function openProblems(deps: OverviewDeps, viewer: Viewer): RecentRun[] {
  const active = new Set(deps.activeRuns().map((run) => run.ticket));
  return listLatestRunPerTicket(deps.db, (run, position) =>
    !active.has(run.ticket) && ENDED_BAD_STATUSES.has(run.status) && visibleTo(run.project, viewer) && stillOpen(deps, run.ticket, position < RECENT_TICKETS));
}

function noteFor(run: RecentRun, deps: OverviewDeps): NoteItem {
  const note = run.reason === undefined ? 'it stopped and needs a look' : firstPlainLine(run.reason);
  return { project: run.project, line: titleOf(deps.db, run.runId, run.ticket), note };
}

function pacerLine(usage: UsageStatus, tz: string, now: Date): string {
  if (usage.pausedUntil === undefined && usage.telemetry.state === 'exhausted') return firstPlainLine(usage.telemetry.detail);
  if (usage.pausedUntil === undefined) {
    const state = usage.telemetry.state === 'degraded' ? 'Usage readings missing: running carefully, fewer at once, important work first.' : 'Working normally.';
    return usage.weekly === undefined ? state : `${state} ${firstPlainLine(usage.weekly)}`;
  }
  const pausedAt = new Date(usage.pausedUntil * MS_PER_SECOND);
  const until = dayKey(pausedAt, tz) === dayKey(now, tz) ? clockTime(pausedAt, tz) : weekdayClockTime(pausedAt, tz);
  const why = usage.pauseReason === undefined || usage.pauseReason === '' ? '' : `: ${firstPlainLine(usage.pauseReason)}`;
  return `Paused until ${until} (Toronto time)${why}.`;
}

export function overviewView(deps: OverviewDeps, viewer: Viewer): OverviewView {
  const problems = openProblems(deps, viewer);
  const needKevin = runsNeedingKevin(deps.db, problems);
  const waiting = problems.filter((run) => needKevin.has(run.runId)).map((run) => noteFor(run, deps));
  const awaitRelease = runsAwaitingRelease(deps.db, problems);
  const stuck = problems.filter((run) => !needKevin.has(run.runId) && !awaitRelease.has(run.runId)).map((run) => noteFor(run, deps));
  return { now: running(deps, viewer), done: doneToday(deps, viewer), waiting, stuck, pacer: pacerLine(deps.usage(), deps.tz, deps.now()), signed_in: viewer.chat };
}
