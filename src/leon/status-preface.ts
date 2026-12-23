import type { DatabaseSync } from 'node:sqlite';
import { githubAuthPauseReason } from '../coordinator/credential-pause.js';
import { listActiveHolds } from '../store/holds.js';
import { queueView } from '../messaging/decision-queue.js';
import { listRecentRuns } from '../store/runs.js';
import { fenceUntrusted } from '../untrusted.js';

/**
 * Kevin's turns resume one long-lived conversation, while heartbeat and job turns run as fresh
 * sessions. Without this snapshot, nothing those turns saw or sent reaches Kevin's conversation and
 * Leon answers from stale context. Code builds it from the database at the start of every Kevin turn.
 */

export const STATUS_RECENT_RUNS = 5;
export const STATUS_RECENT_NOTICES = 5;
const NOTICE_TEXT_LIMIT = 600;
const KEVIN_ACTOR = 'kevin';
const CONVERSATION_REPLY_KIND = 'conversation_reply';

interface RunningRun {
  runId: string;
  project: string;
  ticket: string;
  directive: number;
  startedAt: string;
}

interface SentNotice {
  ts: string;
  kind: string;
  text: string;
}

function runningRuns(db: DatabaseSync): RunningRun[] {
  const rows = db.prepare('SELECT id, project, ticket, directive, started_at FROM runs WHERE ended_at IS NULL ORDER BY started_at ASC').all();
  return rows.map((row) => ({
    runId: String(row['id']),
    project: String(row['project']),
    ticket: String(row['ticket']),
    directive: Number(row['directive']),
    startedAt: String(row['started_at']),
  }));
}

/** Timestamp of Kevin's latest Telegram message, or undefined if he never wrote. */
export function lastKevinMessageAt(db: DatabaseSync): string | undefined {
  const row = db.prepare("SELECT MAX(ts) AS ts FROM events WHERE kind = 'message' AND actor = ?").get(KEVIN_ACTOR);
  const ts = row?.['ts'];
  return typeof ts === 'string' ? ts : undefined;
}

function truncate(text: string): string {
  return text.length <= NOTICE_TEXT_LIMIT ? text : `${text.slice(0, NOTICE_TEXT_LIMIT)}…`;
}

/** Alerts Bullpen sent Kevin after `since` (all time when undefined), oldest first. Replies to Kevin are left out. */
function noticesSentSince(db: DatabaseSync, since: string | undefined): SentNotice[] {
  const rows = db
    .prepare('SELECT ts, kind, text FROM notices WHERE sent = 1 AND kind != ? AND ts > ? ORDER BY ts DESC, id DESC LIMIT ?')
    .all(CONVERSATION_REPLY_KIND, since ?? '', STATUS_RECENT_NOTICES);
  return rows.reverse().map((row) => ({ ts: String(row['ts']), kind: String(row['kind']), text: truncate(String(row['text'])) }));
}

function runningSection(db: DatabaseSync): string {
  const running = runningRuns(db);
  if (running.length === 0) return 'Running coordinators: none.';
  return `Running coordinators:\n${fenceUntrusted('coordinator', JSON.stringify(running))}`;
}

function recentRunsSection(db: DatabaseSync): string {
  const runs = listRecentRuns(db, { limit: STATUS_RECENT_RUNS });
  if (runs.length === 0) return 'Ended runs: none yet.';
  return `Latest ended runs, newest first (recent_runs has more):\n${fenceUntrusted('coordinator', JSON.stringify(runs))}`;
}

function noticesSection(db: DatabaseSync, since: string | undefined): string {
  const notices = noticesSentSince(db, since);
  if (notices.length === 0) return 'Alerts sent to Kevin since his last message: none.';
  return `Alerts sent to Kevin since his last message (from heartbeat or job turns he did not see you handle):\n${fenceUntrusted('leon', JSON.stringify(notices))}`;
}

/** Kevin's holds in force now (until is an ISO instant, null: until released). Reasons are Leon's or code's text: fenced. */
function holdsSection(db: DatabaseSync, now: Date): string {
  const holds = listActiveHolds(db, now).map((hold) => ({ ticket: hold.ticket, reason: hold.reason, setBy: hold.setBy, until: hold.untilIso ?? null }));
  if (holds.length === 0) return 'Tickets on hold: none.';
  return `Tickets on hold (dispatch refuses them; release_hold only when Kevin lifts one):\n${fenceUntrusted('leon', JSON.stringify(holds))}`;
}

/** BULLPEN-174: what waits in Kevin's decision queue, so Leon neither asks it again nor talks about what Kevin has not seen. */
function decisionQueueSection(db: DatabaseSync, now: Date): string {
  const view = queueView(db, now);
  if (view.waiting.length === 0 && view.logNew === 0 && view.open.length === 0) return 'Decision queue: empty.';
  return `Decision queue (Kevin sees waiting items one at a time when he taps Ready; do not raise them before he has):\n${fenceUntrusted('leon', JSON.stringify(view))}`;
}

/** BULLPEN-152: said on every turn while the GitHub credential is rejected, not once per six hours like the notice. */
function credentialPauseSection(db: DatabaseSync, now: Date): string {
  const reason = githubAuthPauseReason(db, now);
  if (reason === undefined) return 'GitHub credential: not paused.';
  return `GitHub credential PAUSED: ${reason}. Starts bounce back to Ready until Kevin replaces it; say this, not the usage pacer, when asked why a start did not run.`;
}

/**
 * The snapshot that starts every Kevin turn. `kevinSince` must be read before Kevin's new message
 * is logged, so the notices he has not yet answered are kept.
 */
export function bullpenStatusPreface(db: DatabaseSync, projectNames: readonly string[], kevinSince: string | undefined, now: Date = new Date()): string {
  return [
    'Bullpen status, read from its database just now. It is current: trust it over anything earlier in this conversation, and check the queue of every project (list_queue takes one project) before saying a queue is empty.',
    `Managed projects: ${projectNames.join(', ')}.`,
    runningSection(db),
    recentRunsSection(db),
    noticesSection(db, kevinSince),
    holdsSection(db, now),
    decisionQueueSection(db, now),
    credentialPauseSection(db, now),
  ].join('\n');
}
