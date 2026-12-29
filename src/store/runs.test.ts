import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from './db.js';
import { appendEvent } from './events.js';
import { Redactor } from './redact.js';
import { listRecentRuns } from './runs.js';

function insertRun(db: DatabaseSync, id: string, project: string, status: string, endedAt: string | null): void {
  db.prepare(
    'INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome) VALUES (?, ?, ?, 0, ?, ?, ?, ?)',
  ).run(id, project, `${id}-T`, status, '2026-12-01T00:00:00Z', endedAt, status === 'running' ? null : status);
}

function logRunEvent(db: DatabaseSync, kind: 'blocked' | 'error' | 'usage_pause' | 'done', payload: Record<string, unknown>): void {
  appendEvent(db, new Redactor(), { actor: 'bullpen', kind, payload });
}

test('listRecentRuns returns ended runs newest first, never running ones', () => {
  const db = openDatabase(':memory:');
  insertRun(db, 'r1', 'overpour', 'done', '2026-12-01T01:00:00Z');
  insertRun(db, 'r2', 'overpour', 'blocked', '2026-12-01T03:00:00Z');
  insertRun(db, 'r3', 'overpour', 'running', null);
  insertRun(db, 'r4', 'overpour', 'stopped', '2026-12-01T03:00:00Z');
  const runs = listRecentRuns(db, { limit: 10 });
  assert.deepEqual(runs.map((run) => run.runId), ['r4', 'r2', 'r1']);
  assert.deepEqual(runs[2], {
    runId: 'r1',
    project: 'overpour',
    ticket: 'r1-T',
    directive: 0,
    status: 'done',
    outcome: 'done',
    server: 'unknown',
    startedAt: '2026-12-01T00:00:00Z',
    endedAt: '2026-12-01T01:00:00Z',
  });
});

test('listRecentRuns filters by project and honours the limit', () => {
  const db = openDatabase(':memory:');
  insertRun(db, 'a', 'overpour', 'done', '2026-12-01T01:00:00Z');
  insertRun(db, 'b', 'other', 'done', '2026-12-01T02:00:00Z');
  insertRun(db, 'c', 'overpour', 'done', '2026-12-01T03:00:00Z');
  assert.deepEqual(listRecentRuns(db, { project: 'overpour', limit: 10 }).map((run) => run.runId), ['c', 'a']);
  assert.deepEqual(listRecentRuns(db, { limit: 1 }).map((run) => run.runId), ['c']);
});

test('listRecentRuns adds the reason from the latest blocked/error/usage_pause event of that run', () => {
  const db = openDatabase(':memory:');
  insertRun(db, 'b', 'overpour', 'blocked', '2026-12-01T01:00:00Z');
  insertRun(db, 'e', 'overpour', 'finalize_failed', '2026-12-01T02:00:00Z');
  insertRun(db, 'u', 'overpour', 'released', '2026-12-01T03:00:00Z');
  insertRun(db, 'd', 'overpour', 'done', '2026-12-01T04:00:00Z');
  logRunEvent(db, 'error', { runId: 'b', attempt: 1, message: 'first attempt failed' });
  logRunEvent(db, 'blocked', { runId: 'b', reason: 'tests fail on main' });
  logRunEvent(db, 'blocked', { runId: 'e', reason: 'x' });
  logRunEvent(db, 'error', { runId: 'e', message: 'workbench finalize failed: down' });
  logRunEvent(db, 'usage_pause', { runId: 'u', resetsAt: 1796200000 });
  logRunEvent(db, 'done', { runId: 'd', summary: 'ok' });
  const reasons = Object.fromEntries(listRecentRuns(db, { limit: 10 }).map((run) => [run.runId, run.reason]));
  assert.deepEqual(reasons, {
    b: 'tests fail on main',
    e: 'workbench finalize failed: down',
    u: `usage limit reached; resets at ${new Date(1796200000 * 1000).toISOString()}`,
    d: undefined,
  });
});
