import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import type { ChangedField } from './apply.js';
import type { TriageAction, TriageDecision } from './decision.js';

/**
 * Tess's event log: one `triage` event per triaged ticket (ids, action and the names of the fields changed;
 * never ticket text) and a `triage_skipped` event per ticket left for a later run. The blocked question
 * (Tess's own text, capped by the decision schema) is kept so the morning brief can list it.
 */

export const TRIAGE_ACTOR = 'triage';

/** Why a ticket was left in backlog this run. Category names only. */
export type TriageSkipReason = 'no_decision' | 'invalid_decision' | 'version_conflict' | 'workbench_error' | 'query_failed';

export interface TriagedTicket {
  projectId: string;
  ticketId: string;
}

export interface TriageTotals {
  ready: number;
  duplicate: number;
  blocked: number;
}

export interface BlockedQuestion {
  ticket: string;
  question: string;
}

export interface RecentTriageDecision {
  ts: string;
  ticket: string;
  project: string;
  action: string;
}

function decisionDetail(decision: TriageDecision): Record<string, unknown> {
  if (decision.action === 'duplicate') return { duplicateOf: decision.duplicateOf };
  if (decision.action === 'blocked') return { question: decision.question, options: decision.options };
  return {};
}

export function recordTriaged(db: DatabaseSync, redactor: Redactor, ticket: TriagedTicket, decision: TriageDecision, fields: ChangedField[], commented: boolean): void {
  appendEvent(db, redactor, {
    actor: TRIAGE_ACTOR,
    kind: 'triage',
    project: ticket.projectId,
    ticket: ticket.ticketId,
    payload: { ticket: ticket.ticketId, project: ticket.projectId, action: decision.action, fields, commented, ...decisionDetail(decision) },
  });
}

export function recordSkipped(db: DatabaseSync, redactor: Redactor, ticket: TriagedTicket, reason: TriageSkipReason, detail?: string): void {
  appendEvent(db, redactor, {
    actor: TRIAGE_ACTOR,
    kind: 'triage_skipped',
    project: ticket.projectId,
    ticket: ticket.ticketId,
    payload: detail === undefined ? { reason } : { reason, detail },
  });
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function triageRows(db: DatabaseSync, since: Date, now: Date): Record<string, unknown>[] {
  return db
    .prepare("SELECT ticket, payload FROM events WHERE kind = 'triage' AND ts > ? AND ts <= ? ORDER BY id")
    .all(since.toISOString(), now.toISOString());
}

function payloadOf(row: Record<string, unknown>): Record<string, unknown> {
  const parsed: unknown = JSON.parse(String(row['payload']));
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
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

/** The questions of tickets blocked in (since, now], oldest first. */
export function blockedQuestionsSince(db: DatabaseSync, since: Date, now: Date): BlockedQuestion[] {
  return triageRows(db, since, now)
    .map((row) => ({ ticket: stringOf(row['ticket']), payload: payloadOf(row) }))
    .filter((row) => row.payload['action'] === 'blocked')
    .map((row) => ({ ticket: row.ticket, question: stringOf(row.payload['question']) }));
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
