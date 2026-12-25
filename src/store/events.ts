import type { DatabaseSync } from 'node:sqlite';
import type { Redactor } from './redact.js';

export type EventKind =
  | 'message' | 'dispatch' | 'refused' | 'tool_use' | 'subagent_start' | 'subagent_stop'
  | 'test' | 'commit' | 'push' | 'deploy' | 'health' | 'stuck' | 'blocked' | 'done'
  | 'usage' | 'usage_pause' | 'ask' | 'answer' | 'run_start' | 'run_end' | 'boardroom_ask_posted'
  | 'telegram_rejected' | 'isolation_disabled' | 'error' | 'warn'
  | 'heartbeat' | 'job_run' | 'job_skipped' | 'usage_resume' | 'notice' | 'notice_edit' | 'decision_queue' | 'overflow_run' | 'rotation'
  | 'memory_pruned' | 'audit' | 'blog_draft' | 'blog_rejected' | 'blog_published' | 'triage' | 'triage_skipped' | 'triage_run' | 'triage_paused' | 'triage_answer' | 'triage_question_shown' | 'queue_cleared' | 'button_withdrawn'
  | 'hold' | 'hold_released' | 'ticket_decision' | 'resource_limit' | 'healing' | 'ticket_start' | 'model_choice' | 'model_retry'
  | 'prototype_reply' | 'proposal' | 'retro' | 'setup_timing' | 'capture'
  // BULLPEN-122: Leon's project group (adopted, a topic created or bound) and a design question with screenshots.
  | 'telegram_group' | 'telegram_topic' | 'choice_ask'
  // BULLPEN-182: a done result's before and after pictures, uploaded and shown on the ticket (or why not).
  | 'result_pictures'
  // BULLPEN-129: one turn's advisor calls (Haiku consulting Opus): reasons, latency, tokens and cost.
  | 'advisor'
  // BULLPEN-179: the message router's choice for one of Kevin's messages to a prototype bot or a project topic.
  | 'route'
  // BULLPEN-161: one finished SDK query's tokens, list-price cost and time (src/usage/model-calls.ts).
  | 'model_call'
  // BULLPEN-211: Kevin's approval, in his own conversation, of a Ready ticket from outside as it reads now.
  | 'outside_approval'
  // BULLPEN-193: a run that failed only because GitHub or the vault was down, and its retry once that answers again.
  | 'outage_retry'
  // BULLPEN-326: a start the sprint window allowed without a keg-stamper approval, logged with its grant.
  | 'self_start_window'
  // BULLPEN-263: Bullpen's diagnostic summary of a run that ended without a usable coordinator result.
  | 'run_diagnostic'
  // BULLPEN-289: a project's deploys paused on Keg's change request: its one notice, and its end.
  | 'deploy_pause'
  // BULLPEN-318: an ordering edge inferred between two tickets naming the same code, its clearing, or a scope too vague to judge.
  | 'inferred_order'
  // BULLPEN-212: a housekeeping task's dry run or run, Kevin's answer to its list, and each item removed or kept.
  | 'housekeeping';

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

/** Rows read for a reader that must not fail on one bad row (the web API and stream). */
export interface EventPage {
  /** The rows that parsed, in id order. */
  events: StoredEvent[];
  /** Ids of rows whose payload did not parse; they are skipped. */
  badIds: number[];
  /** The highest id read, good or bad; undefined when no row was read. A reader continues after it. */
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

/** Up to `limit` rows after `afterId`, in id order, skipping rows that do not parse. */
export function readEventsAfter(db: DatabaseSync, afterId: number, limit: number): EventPage {
  return toEventPage(db.prepare('SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT ?').all(afterId, limit));
}

/** The newest `limit` rows, oldest first (a replay on load), skipping rows that do not parse. */
export function readLatestEvents(db: DatabaseSync, limit: number): EventPage {
  return toEventPage(db.prepare('SELECT * FROM (SELECT * FROM events ORDER BY id DESC LIMIT ?) ORDER BY id ASC').all(limit));
}

/** The newest `limit` `message` rows written by any of `actors`, oldest first (index events_kind_actor_id). */
export function readLatestMessages(db: DatabaseSync, actors: readonly string[], limit: number): EventPage {
  if (actors.length === 0) return toEventPage([]);
  const placeholders = actors.map(() => '?').join(', ');
  const rows = db
    .prepare(`SELECT * FROM (SELECT * FROM events WHERE kind = 'message' AND actor IN (${placeholders}) ORDER BY id DESC LIMIT ?) ORDER BY id ASC`)
    .all(...actors, limit);
  return toEventPage(rows);
}

/** The newest `limit` rows of one kind whose payload `stage` is `stage`, newest first, skipping rows that do not parse. */
export function readLatestEventsOfStage(db: DatabaseSync, kind: string, stage: string, limit: number): EventPage {
  // A plain text match narrows the rows; the parse in toEventPage skips a malformed payload, and the stage is checked in code.
  const page = toEventPage(db.prepare('SELECT * FROM events WHERE kind = ? AND payload LIKE ? ORDER BY id DESC LIMIT ?').all(kind, `%"stage":"${stage}"%`, limit));
  return { ...page, events: page.events.filter((event) => event.payload['stage'] === stage) };
}

/** The id of the newest event; 0 when there is none. */
export function latestEventId(db: DatabaseSync): number {
  const row = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM events').get();
  return Number(row?.['id'] ?? 0);
}
