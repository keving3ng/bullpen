import type { DatabaseSync } from 'node:sqlite';
import type { Redactor } from './redact.js';

export type EventKind =
  | 'message' | 'dispatch' | 'refused' | 'tool_use' | 'subagent_start' | 'subagent_stop'
  | 'test' | 'commit' | 'push' | 'deploy' | 'health' | 'stuck' | 'blocked' | 'done'
  | 'usage' | 'usage_pause' | 'ask' | 'answer' | 'run_start' | 'run_end'
  | 'telegram_rejected' | 'isolation_disabled' | 'error'
  | 'heartbeat' | 'job_run' | 'job_skipped' | 'usage_resume' | 'notice' | 'overflow_run' | 'rotation'
  | 'memory_pruned' | 'audit' | 'blog_draft' | 'blog_rejected' | 'blog_published' | 'triage' | 'triage_skipped' | 'triage_run' | 'triage_paused' | 'triage_answer'
  | 'hold' | 'hold_released';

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
