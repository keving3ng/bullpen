import type { DatabaseSync } from 'node:sqlite';
import type { Redactor } from './redact.js';
import { TOOL_END_KIND } from './tool-end.js';

export type EventKind =
  | 'message' | 'dispatch' | 'refused' | 'tool_use' | 'tool_end' | 'subagent_start' | 'subagent_stop'
  | 'test' | 'commit' | 'push' | 'deploy' | 'health' | 'stuck' | 'blocked' | 'done'
  | 'usage' | 'usage_pause' | 'ask' | 'answer' | 'run_start' | 'run_end' | 'boardroom_ask_posted' | 'boardroom_question_retry'
  | 'telegram_rejected' | 'isolation_disabled' | 'error' | 'warn'
  | 'heartbeat' | 'job_run' | 'job_skipped' | 'usage_resume' | 'notice' | 'notice_edit' | 'decision_queue' | 'overflow_run' | 'rotation'
  | 'memory_pruned' | 'audit' | 'review_ticket' | 'blog_draft' | 'blog_rejected' | 'blog_published' | 'triage' | 'triage_skipped' | 'triage_run' | 'complexity_check' | 'triage_paused' | 'triage_answer' | 'triage_question_shown' | 'queue_cleared' | 'button_withdrawn'
  | 'hold' | 'hold_released' | 'ticket_decision' | 'ticket_closed' | 'ticket_reopen_started' | 'ticket_reopened' | 'resource_limit' | 'healing' | 'ticket_start' | 'model_choice' | 'model_retry'
  | 'prototype_reply' | 'proposal' | 'retro' | 'setup_timing' | 'capture'
  | 'telegram_group' | 'telegram_topic' | 'choice_ask'
  | 'result_pictures'
  | 'advisor'
  | 'route'
  | 'model_call'
  | 'outside_approval'
  | 'outage_retry'
  | 'self_start'
  | 'self_start_check'
  | 'question_check'
  | 'run_diagnostic'
  | 'deploy_pause'
  | 'chatgpt'
  | 'inferred_order'
  | 'p0_wait'
  | 'housekeeping'
  | 'lesson'
  | 'assumption_check'
  | 'suite_run'
  | 'test_catalog'
  | 'report'
  | 'reroute'
  | 'start_offer'
  | 'command_memory'
  | 'handoff' | 'handoff_ended';

export interface NewEvent {
  actor: string;
  kind: EventKind;
  project?: string;
  ticket?: string;
  directive?: number;
  payload: Record<string, unknown>;
}

export interface StoredEvent extends NewEvent {
  id: number;
  ts: string;
}

function parsePayload(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Stored event payload is not an object');
  }
  return parsed as Record<string, unknown>;
}

function toStoredEvent(row: Record<string, unknown>): StoredEvent {
  const event: StoredEvent = {
    id: Number(row['id']),
    ts: String(row['ts']),
    actor: String(row['actor']),
    kind: String(row['kind']) as EventKind,
    payload: parsePayload(String(row['payload'])),
  };
  if (row['project'] !== null) event.project = String(row['project']);
  if (row['ticket'] !== null) event.ticket = String(row['ticket']);
  if (row['directive'] !== null) event.directive = Number(row['directive']);
  return event;
}

function redactText(redactor: Redactor, value: string | undefined): string | null {
  if (value === undefined) return null;
  return redactor.redact(value);
}

export function appendEvent(db: DatabaseSync, redactor: Redactor, event: NewEvent): number {
  const payload = redactor.redact(JSON.stringify(event.payload));
  const result = db
    .prepare('INSERT INTO events (ts, actor, kind, project, ticket, directive, payload) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(
      new Date().toISOString(),
      redactor.redact(event.actor),
      event.kind,
      redactText(redactor, event.project),
      redactText(redactor, event.ticket),
      event.directive ?? null,
      payload,
    );
  return Number(result.lastInsertRowid);
}

export function listEvents(db: DatabaseSync, afterId: number, limit: number): StoredEvent[] {
  const rows = db.prepare('SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT ?').all(afterId, limit);
  return rows.map(toStoredEvent);
}

export interface EventPage {
  events: StoredEvent[];
  badIds: number[];
  lastScannedId: number | undefined;
}

function toEventPage(rows: Record<string, unknown>[]): EventPage {
  const page: EventPage = { events: [], badIds: [], lastScannedId: undefined };
  for (const row of rows) {
    const id = Number(row['id']);
    page.lastScannedId = id;
    try {
      page.events.push(toStoredEvent(row));
    } catch {
      page.badIds.push(id);
    }
  }
  return page;
}

export function readEventsAfter(db: DatabaseSync, afterId: number, limit: number): EventPage {
  return toEventPage(db.prepare('SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT ?').all(afterId, limit));
}

export function readLatestEvents(db: DatabaseSync, limit: number): EventPage {
  return toEventPage(db.prepare('SELECT * FROM (SELECT * FROM events WHERE kind <> ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC').all(TOOL_END_KIND, limit));
}

export function readLatestMessages(db: DatabaseSync, actors: readonly string[], limit: number): EventPage {
  if (actors.length === 0) return toEventPage([]);
  const placeholders = actors.map(() => '?').join(', ');
  const rows = db
    .prepare(`SELECT * FROM (SELECT * FROM events WHERE kind = 'message' AND actor IN (${placeholders}) ORDER BY id DESC LIMIT ?) ORDER BY id ASC`)
    .all(...actors, limit);
  return toEventPage(rows);
}

export function readLatestEventsOfStage(db: DatabaseSync, kind: string, stage: string, limit: number): EventPage {
  const page = toEventPage(db.prepare('SELECT * FROM events WHERE kind = ? AND payload LIKE ? ORDER BY id DESC LIMIT ?').all(kind, `%"stage":"${stage}"%`, limit));
  return { ...page, events: page.events.filter((event) => event.payload['stage'] === stage) };
}

export function latestEventId(db: DatabaseSync): number {
  const row = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM events').get();
  return Number(row?.['id'] ?? 0);
}
