import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import type { ChangedField } from './apply.js';
import type { TriageAction, TriageDecision } from './decision.js';
import { isRecommendation } from './recommendation.js';
import type { Recommendation } from './recommendation.js';

export const TRIAGE_ACTOR = 'triage';
export const STUCK_SKIP_COUNT = 3;
const STUCK_REASONS: readonly TriageSkipReason[] = ['no_decision', 'invalid_decision', 'query_failed', 'cancel_requested'];
const WORKBENCH_REFUSAL_MIN = 400;
const WORKBENCH_REFUSAL_MAX = 499;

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

export interface BlockedQuestion {
  eventId: number;
  ticket: string;
  question: string;
  options: string[];
  provenance: boolean;
  version: number | undefined;
  recommended: Recommendation | undefined;
}

export interface KevinAnswer {
  question: string;
  option: string;
  optionIndex?: number;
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

const HELD_ACTION = 'held';

export interface TriageWrite {
  fields: ChangedField[];
  commented: boolean;
  held?: true;
  version: number;
  textFingerprint: string;
  channel?: 'workbench';
}

export function recordTriaged(db: DatabaseSync, redactor: Redactor, ticket: TriagedTicket, decision: TriageDecision, write: TriageWrite): void {
  appendEvent(db, redactor, {
    actor: TRIAGE_ACTOR,
    kind: 'triage',
    project: ticket.projectId,
    ticket: ticket.ticketId,
    payload: {
      ticket: ticket.ticketId, project: ticket.projectId, action: write.held === true ? HELD_ACTION : decision.action, fields: write.fields, commented: write.commented,
      version: write.version, textFingerprint: write.textFingerprint, ...decisionDetail(decision), ...(write.channel === undefined ? {} : { channel: write.channel }),
    },
  });
}

export function recordSkipped(db: DatabaseSync, redactor: Redactor, ticket: TriagedTicket, reason: TriageSkipReason, detail?: string, status?: number): void {
  const payload: Record<string, unknown> = { reason, version: ticket.version };
  if (detail !== undefined) payload['detail'] = detail;
  if (status !== undefined) payload['status'] = status;
  appendEvent(db, redactor, { actor: TRIAGE_ACTOR, kind: 'triage_skipped', project: ticket.projectId, ticket: ticket.ticketId, payload });
}

export function recordRun(db: DatabaseSync, redactor: Redactor, run: TriageRunRecord): void {
  appendEvent(db, redactor, { actor: TRIAGE_ACTOR, kind: 'triage_run', payload: { ...run } });
}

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

export const TRIAGE_WAIT_SECONDS = 60 * 60;
export const AWAITING_TRIAGE_REASON = 'awaiting_triage';

export interface TriageWaitTicket {
  id: string;
  createdAt?: number;
  priority: number;
  acceptance: string;
  complexity?: number;
}

function needsNoTriageWait(ticket: TriageWaitTicket): boolean {
  return ticket.priority === 0 || (ticket.acceptance.trim() !== '' && ticket.complexity !== undefined);
}

export function refuseUntriagedTicket(db: DatabaseSync, ticket: TriageWaitTicket, now: Date, since: number): string | undefined {
  const createdAt = ticket.createdAt ?? 0;
  if (createdAt <= 0 || createdAt < since || now.getTime() / 1000 - createdAt >= TRIAGE_WAIT_SECONDS) return undefined;
  if (needsNoTriageWait(ticket)) return undefined;
  const row = db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'triage' AND upper(ticket) = ? LIMIT 1").get(ticket.id.toUpperCase());
  return row === undefined ? AWAITING_TRIAGE_REASON : undefined;
}

export function undecidedFingerprints(db: DatabaseSync): Map<string, string> {
  const rows = db.prepare("SELECT ticket, payload FROM events WHERE kind = 'triage' AND ticket IS NOT NULL ORDER BY id").all();
  const latest = new Map<string, string>();
  for (const row of rows) {
    const payload = payloadOf(row);
    const ticket = String(row['ticket']).toUpperCase();
    const fingerprint = payload['textFingerprint'];
    const undecided = payload['action'] === HELD_ACTION || (payload['action'] === 'blocked' && payload['toKevin'] === false);
    if (undecided && typeof fingerprint === 'string') latest.set(ticket, fingerprint);
    else latest.delete(ticket);
  }
  return latest;
}

export function triagedTicketIds(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT DISTINCT ticket FROM events WHERE kind = 'triage' AND ticket IS NOT NULL").all();
  return new Set(rows.map((row) => String(row['ticket']).toUpperCase()));
}

export function handledTicketIds(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT DISTINCT ticket FROM events WHERE kind IN ('triage', 'ticket_decision') AND ticket IS NOT NULL").all();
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
  if (payload['action'] !== 'blocked' || !Array.isArray(options) || payload['toKevin'] === false || payload['channel'] === 'workbench') return undefined;
  const version = payload['version'];
  return {
    eventId: id, ticket, question: stringOf(payload['question']), options: options.map(String), provenance: payload['provenance'] === true,
    version: typeof version === 'number' ? version : undefined, recommended: isRecommendation(payload['recommended']) ? payload['recommended'] : undefined,
  };
}

export function blockedQuestionsSince(db: DatabaseSync, since: Date, now: Date): BlockedQuestion[] {
  return triageRows(db, since, now)
    .map((row) => blockedQuestionOf(Number(row['id']), stringOf(row['ticket']), payloadOf(row)))
    .filter((question): question is BlockedQuestion => question !== undefined);
}

export function storedBlockedQuestion(db: DatabaseSync, eventId: number): BlockedQuestion | undefined {
  const row = db.prepare("SELECT id, ticket, payload FROM events WHERE id = ? AND kind = 'triage'").get(eventId);
  if (row === undefined) return undefined;
  return blockedQuestionOf(Number(row['id']), stringOf(row['ticket']), payloadOf(row));
}

export function recentTriageDecisions(db: DatabaseSync, limit: number): RecentTriageDecision[] {
  const rows = db.prepare("SELECT ts, project, ticket, payload FROM events WHERE kind = 'triage' ORDER BY id DESC LIMIT ?").all(limit);
  return rows.map((row) => ({
    ts: stringOf(row['ts']),
    ticket: stringOf(row['ticket']),
    project: stringOf(row['project']),
    action: stringOf(payloadOf(row)['action']),
  }));
}

export function skippedCountSince(db: DatabaseSync, since: Date, now: Date): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'triage_skipped' AND ts > ? AND ts <= ?")
    .get(since.toISOString(), now.toISOString());
  return Number(row?.['n'] ?? 0);
}

export function latestStuckCount(db: DatabaseSync, now: Date): number {
  const row = db.prepare("SELECT payload FROM events WHERE kind = 'triage_run' AND ts <= ? ORDER BY id DESC LIMIT 1").get(now.toISOString());
  if (row === undefined) return 0;
  const stuck = payloadOf(row)['stuck'];
  return typeof stuck === 'number' ? stuck : 0;
}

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
