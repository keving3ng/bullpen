import type { DatabaseSync } from 'node:sqlite';
import { redactDeep } from './redact.js';
import type { Redactor } from './redact.js';

export interface SavedAttempt {
  attempt: number;
  model: string;
  grantedUsd: number | undefined;
  startedAt: string;
  pass: number | undefined;
  passAttempt: number | undefined;
  earlierResultLeft: boolean | undefined;
  restarted: boolean;
  visualAllowed: boolean;
  result: unknown;
}

export type NewAttempt = Pick<SavedAttempt, 'attempt' | 'model' | 'grantedUsd' | 'startedAt' | 'visualAllowed'> & { pass: number; passAttempt: number; earlierResultLeft: boolean };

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

export function saveAttempt(db: DatabaseSync, runId: string, attempt: NewAttempt): void {
  db.prepare('INSERT INTO run_attempts (run_id, attempt, model, granted_usd, started_at, pass, pass_attempt, earlier_result_left, visual_allowed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(runId, attempt.attempt, attempt.model, attempt.grantedUsd ?? null, attempt.startedAt, attempt.pass, attempt.passAttempt, attempt.earlierResultLeft ? 1 : 0, attempt.visualAllowed ? 1 : 0);
}

export function saveAttemptAgentRun(db: DatabaseSync, runId: string, attempt: number, agentRunId: string): void {
  db.prepare('UPDATE run_attempts SET agent_run_id = ? WHERE run_id = ? AND attempt = ?').run(agentRunId, runId, attempt);
}

export function saveAttemptRestarted(db: DatabaseSync, runId: string, attempt: number): void {
  db.prepare('UPDATE run_attempts SET restarted = 1 WHERE run_id = ? AND attempt = ?').run(runId, attempt);
}

export function saveAttemptResult(db: DatabaseSync, redactor: Redactor, runId: string, attempt: number, result: object): void {
  const safe = redactDeep(result, (text) => redactor.redact(text));
  db.prepare('UPDATE run_attempts SET result = ? WHERE run_id = ? AND attempt = ?').run(JSON.stringify(safe), runId, attempt);
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

export function parsedJson(value: unknown): unknown {
  if (typeof value !== 'string') return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function attemptOf(saved: Record<string, unknown>): SavedAttempt {
  const earlierResultLeft = optionalNumber(saved['earlier_result_left']);
  return {
    attempt: Number(saved['attempt']),
    model: String(saved['model']),
    grantedUsd: optionalNumber(saved['granted_usd']),
    startedAt: String(saved['started_at']),
    pass: optionalNumber(saved['pass']),
    passAttempt: optionalNumber(saved['pass_attempt']),
    earlierResultLeft: earlierResultLeft === undefined ? undefined : earlierResultLeft === 1,
    restarted: saved['restarted'] === 1,
    visualAllowed: saved['visual_allowed'] === 1,
    result: parsedJson(saved['result']),
  };
}

export function readRunState(db: DatabaseSync, runId: string): SavedRunState {
  const row = db.prepare('SELECT deadline_at, restart_reason, termination FROM run_state WHERE run_id = ?').get(runId);
  const termination = optionalText(row?.['termination']);
  return {
    deadlineAt: optionalText(row?.['deadline_at']),
    restartReason: optionalText(row?.['restart_reason']),
    termination: termination === undefined ? undefined : (parsedJson(termination) ?? termination),
    messages: db.prepare('SELECT text FROM run_messages WHERE run_id = ? ORDER BY id').all(runId).map((message) => String(message['text'])),
    attempts: db.prepare('SELECT * FROM run_attempts WHERE run_id = ? ORDER BY attempt').all(runId).map(attemptOf),
  };
}
