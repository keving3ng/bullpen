import type { DatabaseSync } from 'node:sqlite';
import type { Redactor } from './redact.js';

export interface SavedAttempt {
  attempt: number;
  model: string;
  grantedUsd: number | undefined;
  startedAt: string;
}

export interface SavedRunState {
  deadlineAt: string | undefined;
  restartReason: string | undefined;
  termination: unknown;
  messages: string[];
  attempts: SavedAttempt[];
}

export function saveDeadline(db: DatabaseSync, runId: string, deadlineAt: Date): void {
  db.prepare('INSERT INTO run_state (run_id, deadline_at) VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET deadline_at = excluded.deadline_at')
    .run(runId, deadlineAt.toISOString());
}

export function saveRestartReason(db: DatabaseSync, redactor: Redactor, runId: string, reason: string): void {
  db.prepare('INSERT INTO run_state (run_id, restart_reason) VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET restart_reason = excluded.restart_reason')
    .run(runId, redactor.redact(reason));
}

export function saveTermination(db: DatabaseSync, redactor: Redactor, runId: string, termination: object): void {
  db.prepare('INSERT INTO run_state (run_id, termination) VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET termination = excluded.termination')
    .run(runId, redactor.redact(JSON.stringify(termination)));
}

export function saveMessage(db: DatabaseSync, redactor: Redactor, runId: string, text: string, queuedAt: Date): void {
  db.prepare('INSERT INTO run_messages (run_id, text, queued_at) VALUES (?, ?, ?)').run(runId, redactor.redact(text), queuedAt.toISOString());
}

export function saveAttempt(db: DatabaseSync, runId: string, attempt: Omit<SavedAttempt, 'attempt'>): void {
  db.prepare('INSERT INTO run_attempts (run_id, attempt, model, granted_usd, started_at) SELECT ?, COALESCE(MAX(attempt), 0) + 1, ?, ?, ? FROM run_attempts WHERE run_id = ?')
    .run(runId, attempt.model, attempt.grantedUsd ?? null, attempt.startedAt, runId);
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function readRunState(db: DatabaseSync, runId: string): SavedRunState {
  const row = db.prepare('SELECT deadline_at, restart_reason, termination FROM run_state WHERE run_id = ?').get(runId);
  const termination = optionalText(row?.['termination']);
  return {
    deadlineAt: optionalText(row?.['deadline_at']),
    restartReason: optionalText(row?.['restart_reason']),
    termination: termination === undefined ? undefined : (JSON.parse(termination) as unknown),
    messages: db.prepare('SELECT text FROM run_messages WHERE run_id = ? ORDER BY id').all(runId).map((message) => String(message['text'])),
    attempts: db.prepare('SELECT attempt, model, granted_usd, started_at FROM run_attempts WHERE run_id = ? ORDER BY attempt').all(runId).map((saved) => ({
      attempt: Number(saved['attempt']),
      model: String(saved['model']),
      grantedUsd: saved['granted_usd'] === null ? undefined : Number(saved['granted_usd']),
      startedAt: String(saved['started_at']),
    })),
  };
}
