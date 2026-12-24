import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import type { ChangedField } from './apply.js';
import type { TriageAction, TriageDecision } from './decision.js';
import { isRecommendation } from './recommendation.js';
import type { Recommendation } from './recommendation.js';

/**
 * Tess's event log: one `triage` event per triaged ticket (ids, action and the names of the fields changed;
 * never ticket text), a `triage_skipped` event per ticket left for a later run (with the ticket version, so
 * a ticket that keeps failing at one version is recognised as stuck) and one `triage_run` summary per run.
 * The blocked question and options (Tess's or code's text, flattened and capped) are kept so the morning
 * brief can list them and Kevin's tap can be resolved against this record.
 */

export const TRIAGE_ACTOR = 'triage';
/** Skips at one ticket version after which the ticket is not queried again until it changes. */
export const STUCK_SKIP_COUNT = 3;
/**
 * Skip reasons that count toward the per-ticket stuck rule: the ticket itself cannot be triaged as it stands.
 * A cancel request in the comments (BULLPEN-231) counts: the ticket waits for a person, not for triage.
 * A failed query counts too (separately from the run's 3-in-a-row stop); a Workbench error counts only when
 * Workbench refused the write (4xx), never an outage. Version conflicts never count.
 */
const STUCK_REASONS: readonly TriageSkipReason[] = ['no_decision', 'invalid_decision', 'query_failed', 'cancel_requested'];
const WORKBENCH_REFUSAL_MIN = 400;
const WORKBENCH_REFUSAL_MAX = 499;

/** Why a ticket was left in needs_spec this run. Category names only. */
export type TriageSkipReason = 'no_decision' | 'invalid_decision' | 'version_conflict' | 'workbench_error' | 'query_failed' | 'cancel_requested';

export interface TriagedTicket {
  projectId: string;
  ticketId: string;
  version: number;
}

export interface TriageTotals {
  ready: number;
  duplicate: number;
  blocked: number;
}

/** A blocked triage question as stored: the event id names it in tap buttons. */
export interface BlockedQuestion {
  eventId: number;
  ticket: string;
  question: string;
  options: string[];
  provenance: boolean;
  /** The ticket version right after triage blocked it; undefined for events written before versions were stored. */
  version: number | undefined;
  /** The option Tess recommends and why; options has it first. */
  recommended: Recommendation;
}

/** One of Kevin's answers as Bullpen recorded it on his tap (a `triage_answer` event). */
export interface KevinAnswer {
  /** The question (written by Tess or by code): untrusted text. */
  question: string;
  /** The option label he tapped and its 0-based index. */
  option: string;
  optionIndex: number;
}

export interface RecentTriageDecision {
  ts: string;
  ticket: string;
  project: string;
  action: string;
}

export interface TriageRunRecord {
  triaged: number;
  skipped: number;
  stuck: number;
  stopped: boolean;
}

function decisionDetail(decision: TriageDecision): Record<string, unknown> {
  if (decision.action === 'duplicate') return { duplicateOf: decision.duplicateOf };
  if (decision.action === 'blocked') return { question: decision.question, options: decision.options, provenance: decision.provenance, toKevin: decision.toKevin, recommended: decision.recommended };
  return {};
}

/** What triage wrote: the changed field names, whether the comment was posted, and the version after its PATCH. */
export interface TriageWrite {
  fields: ChangedField[];
  commented: boolean;
  version: number;
  /** The ticket's text as Tess read it (ticketTextFingerprint), recorded for an open point it could not decide. */
  textFingerprint: string;
}

/** For a blocked ticket, `version` is the version Kevin's answer is bound to: a later edit voids the question. */
export function recordTriaged(db: DatabaseSync, redactor: Redactor, ticket: TriagedTicket, decision: TriageDecision, write: TriageWrite): void {
  appendEvent(db, redactor, {
    actor: TRIAGE_ACTOR,
    kind: 'triage',
    project: ticket.projectId,
    ticket: ticket.ticketId,
    payload: {
      ticket: ticket.ticketId, project: ticket.projectId, action: decision.action, fields: write.fields, commented: write.commented,
      version: write.version, textFingerprint: write.textFingerprint, ...decisionDetail(decision),
    },
  });
}

/** `status` is the Workbench HTTP status of a `workbench_error`. */
export function recordSkipped(db: DatabaseSync, redactor: Redactor, ticket: TriagedTicket, reason: TriageSkipReason, detail?: string, status?: number): void {
  const payload: Record<string, unknown> = { reason, version: ticket.version };
  if (detail !== undefined) payload['detail'] = detail;
  if (status !== undefined) payload['status'] = status;
  appendEvent(db, redactor, { actor: TRIAGE_ACTOR, kind: 'triage_skipped', project: ticket.projectId, ticket: ticket.ticketId, payload });
}

export function recordRun(db: DatabaseSync, redactor: Redactor, run: TriageRunRecord): void {
  appendEvent(db, redactor, { actor: TRIAGE_ACTOR, kind: 'triage_run', payload: { ...run } });
}

/** True once the ticket was skipped STUCK_SKIP_COUNT times at this version for a reason of its own. */
export function isStuck(db: DatabaseSync, ticketId: string, version: number): boolean {
  const placeholders = STUCK_REASONS.map(() => '?').join(', ');
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM events WHERE kind = 'triage_skipped' AND ticket = ?
      AND json_extract(payload, '$.version') = ?
      AND (json_extract(payload, '$.reason') IN (${placeholders})
        OR (json_extract(payload, '$.reason') = 'workbench_error' AND json_extract(payload, '$.status') BETWEEN ? AND ?))`)
    .get(ticketId, version, ...STUCK_REASONS, WORKBENCH_REFUSAL_MIN, WORKBENCH_REFUSAL_MAX);
  return Number(row?.['n'] ?? 0) >= STUCK_SKIP_COUNT;
}

/** BULLPEN-232: how long a new Ready ticket waits for triage before dispatch starts it anyway (triage runs every 30 min). */
export const TRIAGE_WAIT_SECONDS = 60 * 60;
export const AWAITING_TRIAGE_REASON = 'awaiting_triage';

/** A ticket as the triage wait reads it: the fields Tess would fill, and its priority. */
export interface TriageWaitTicket {
  id: string;
  createdAt?: number;
  priority: number;
  acceptance: string;
  complexity?: number;
}

/**
 * BULLPEN-282: deterministic first. A ticket that already carries what Tess would write into an empty field (its
 * acceptance and its complexity, set by Kevin or its filer) is already classified, and a P0 is never paced; neither
 * waits for her. She still triages it later if it is still unclaimed in Ready, and still fills only missing fields.
 */
function needsNoTriageWait(ticket: TriageWaitTicket): boolean {
  return ticket.priority === 0 || (ticket.acceptance.trim() !== '' && ticket.complexity !== undefined);
}

/**
 * BULLPEN-232: a Ready ticket created since the cutover waits for Tess's first pass before dispatch starts it, so every
 * new ticket goes through triage. The wait ends after TRIAGE_WAIT_SECONDS, so a paused or failing triage never stalls
 * the queue. Backlog tickets (created before the cutover, or with no creation time) never wait, and neither does a
 * P0 or an already classified ticket (needsNoTriageWait).
 */
export function refuseUntriagedTicket(db: DatabaseSync, ticket: TriageWaitTicket, now: Date, since: number): string | undefined {
  const createdAt = ticket.createdAt ?? 0;
  if (createdAt <= 0 || createdAt < since || now.getTime() / 1000 - createdAt >= TRIAGE_WAIT_SECONDS) return undefined;
  if (needsNoTriageWait(ticket)) return undefined;
  const row = db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'triage' AND upper(ticket) = ? LIMIT 1").get(ticket.id.toUpperCase());
  return row === undefined ? AWAITING_TRIAGE_REASON : undefined;
}

/** BULLPEN-232: upper-case ids of every ticket triage ever decided on (a `triage` event); a Ready one is not triaged again. */
/**
 * The ticket text Tess last read for each ticket whose latest triage decision was an open point it could not decide
 * (upper-case ids). A ticket whose text has changed is looked at again.
 */
export function undecidedFingerprints(db: DatabaseSync): Map<string, string> {
  const rows = db.prepare("SELECT ticket, payload FROM events WHERE kind = 'triage' AND ticket IS NOT NULL ORDER BY id").all();
  const latest = new Map<string, string>();
  for (const row of rows) {
    const payload = payloadOf(row);
    const ticket = String(row['ticket']).toUpperCase();
    const fingerprint = payload['textFingerprint'];
    const undecided = payload['action'] === 'blocked' && payload['toKevin'] === false && typeof fingerprint === 'string';
    if (undecided) latest.set(ticket, fingerprint);
    else latest.delete(ticket);
  }
  return latest;
}

export function triagedTicketIds(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT DISTINCT ticket FROM events WHERE kind = 'triage' AND ticket IS NOT NULL").all();
  return new Set(rows.map((row) => String(row['ticket']).toUpperCase()));
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function payloadOf(row: Record<string, unknown>): Record<string, unknown> {
  const parsed: unknown = JSON.parse(String(row['payload']));
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

function triageRows(db: DatabaseSync, since: Date, now: Date): Record<string, unknown>[] {
  return db
    .prepare("SELECT id, ticket, payload FROM events WHERE kind = 'triage' AND ts > ? AND ts <= ? ORDER BY id")
    .all(since.toISOString(), now.toISOString());
}

function isTriageAction(value: string): value is TriageAction {
  return value === 'ready' || value === 'duplicate' || value === 'blocked';
}

/** Tickets triaged in (since, now], by action. */
export function triageTotalsSince(db: DatabaseSync, since: Date, now: Date): TriageTotals {
  const totals: TriageTotals = { ready: 0, duplicate: 0, blocked: 0 };
  for (const row of triageRows(db, since, now)) {
    const action = stringOf(payloadOf(row)['action']);
    if (isTriageAction(action)) totals[action] += 1;
  }
  return totals;
}

function blockedQuestionOf(id: number, ticket: string, payload: Record<string, unknown>): BlockedQuestion | undefined {
  const options = payload['options'];
  // A question the agent decides (toKevin false) is never a question to Kevin.
  if (payload['action'] !== 'blocked' || !Array.isArray(options) || payload['toKevin'] === false) return undefined;
  // A question to Kevin with no recommendation is not sent: it was never a question a person could answer on its own.
  if (!isRecommendation(payload['recommended'])) return undefined;
  const version = payload['version'];
  return {
    eventId: id, ticket, question: stringOf(payload['question']), options: options.map(String), provenance: payload['provenance'] === true,
    version: typeof version === 'number' ? version : undefined, recommended: payload['recommended'],
  };
}

/** The questions of tickets blocked in (since, now], oldest first. */
export function blockedQuestionsSince(db: DatabaseSync, since: Date, now: Date): BlockedQuestion[] {
  return triageRows(db, since, now)
    .map((row) => blockedQuestionOf(Number(row['id']), stringOf(row['ticket']), payloadOf(row)))
    .filter((question): question is BlockedQuestion => question !== undefined);
}

/** The stored blocked question of one `triage` event, or undefined (unknown id, or not a blocked decision). */
export function storedBlockedQuestion(db: DatabaseSync, eventId: number): BlockedQuestion | undefined {
  const row = db.prepare("SELECT id, ticket, payload FROM events WHERE id = ? AND kind = 'triage'").get(eventId);
  if (row === undefined) return undefined;
  return blockedQuestionOf(Number(row['id']), stringOf(row['ticket']), payloadOf(row));
}

/** The latest triage decisions, newest first: ids and actions only. */
export function recentTriageDecisions(db: DatabaseSync, limit: number): RecentTriageDecision[] {
  const rows = db.prepare("SELECT ts, project, ticket, payload FROM events WHERE kind = 'triage' ORDER BY id DESC LIMIT ?").all(limit);
  return rows.map((row) => ({
    ts: stringOf(row['ts']),
    ticket: stringOf(row['ticket']),
    project: stringOf(row['project']),
    action: stringOf(payloadOf(row)['action']),
  }));
}

/** `triage_skipped` events in (since, now]. */
export function skippedCountSince(db: DatabaseSync, since: Date, now: Date): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'triage_skipped' AND ts > ? AND ts <= ?")
    .get(since.toISOString(), now.toISOString());
  return Number(row?.['n'] ?? 0);
}

/** needs_spec tickets the latest run at or before `now` left alone as stuck; 0 before any run. */
export function latestStuckCount(db: DatabaseSync, now: Date): number {
  const row = db.prepare("SELECT payload FROM events WHERE kind = 'triage_run' AND ts <= ? ORDER BY id DESC LIMIT 1").get(now.toISOString());
  if (row === undefined) return 0;
  const stuck = payloadOf(row)['stuck'];
  return typeof stuck === 'number' ? stuck : 0;
}

/**
 * Kevin's applied answers for one ticket, oldest first, from Bullpen's own `triage_answer` record (never from
 * comments). Only answers recorded at the ticket's current version count: any later edit voids them.
 */
export function kevinAnswersFor(db: DatabaseSync, ticketId: string, currentVersion: number, limit: number): KevinAnswer[] {
  const rows = db
    .prepare(`SELECT payload FROM events WHERE kind = 'triage_answer' AND actor = 'kevin' AND ticket = ?
      AND json_extract(payload, '$.result') != 'refused' AND json_extract(payload, '$.version') = ? ORDER BY id DESC LIMIT ?`)
    .all(ticketId, currentVersion, limit);
  return rows.reverse().map((row) => {
    const payload = payloadOf(row);
    const optionIndex = payload['optionIndex'];
    return { question: stringOf(payload['question']), option: stringOf(payload['option']), optionIndex: typeof optionIndex === 'number' ? optionIndex : 0 };
  });
}
