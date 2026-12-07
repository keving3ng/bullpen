import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { AUTO_DISPATCH_CAP, isAutoDispatchCapped } from './dispatch-authority.js';
import { openDatabase } from './store/db.js';
import { appendEvent } from './store/events.js';
import { Redactor } from './store/redact.js';

const NOW = new Date();
const TICKET = 'BULLPEN-43';
const redactor = new Redactor();

/** One autonomous dispatch as the supervisor logs it, its runs row, and (when ended) its run_end event. */
function autoRun(db: DatabaseSync, runId: string, end?: { outcome: string; version?: number }, dispatchedAt?: number): void {
  db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at) VALUES (?, 'bullpen', ?, 0, 'running', ?)")
    .run(runId, TICKET, NOW.toISOString());
  appendEvent(db, redactor, { actor: 'supervisor', kind: 'dispatch', project: 'bullpen', ticket: TICKET, directive: 0, payload: { runId, auto: true, ...(dispatchedAt === undefined ? {} : { version: dispatchedAt }) } });
  if (end === undefined) return;
  db.prepare("UPDATE runs SET status = 'ended', outcome = ?, ended_at = ? WHERE id = ?").run(end.outcome, NOW.toISOString(), runId);
  const version = end.version === undefined ? {} : { version: end.version };
  appendEvent(db, redactor, { actor: 'supervisor', kind: 'run_end', project: 'bullpen', ticket: TICKET, directive: 0, payload: { runId, status: 'ended', outcome: end.outcome, ...version } });
}

test('runs that ended claim_failed or setup_failed never count toward the cap', () => {
  const db = openDatabase(':memory:');
  for (let i = 0; i < 6; i += 1) autoRun(db, `claim-${i}`, { outcome: 'claim_failed', version: 4 });
  for (let i = 0; i < 6; i += 1) autoRun(db, `setup-${i}`, { outcome: 'setup_failed', version: 4 });
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, 4), false);
  // Started runs still count, alongside the failures.
  for (let i = 1; i < AUTO_DISPATCH_CAP; i += 1) autoRun(db, `blocked-${i}`, { outcome: 'blocked', version: 4 });
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, 4), false);
  autoRun(db, 'blocked-last', { outcome: 'blocked', version: 4 });
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, 4), true);
});

test('a run still going, or one with no recorded end version, counts', () => {
  const db = openDatabase(':memory:');
  autoRun(db, 'r1', { outcome: 'blocked' });
  autoRun(db, 'r2', { outcome: 'requeued' });
  autoRun(db, 'r3');
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, 99), true);
});

test('a Workbench version past the one the last run left the ticket at resets the count', () => {
  const db = openDatabase(':memory:');
  // Each run releases the ticket back to Ready itself, so the next dispatch sees the version the last run left.
  autoRun(db, 'r1', { outcome: 'requeued', version: 3 }, 1);
  autoRun(db, 'r2', { outcome: 'requeued', version: 6 }, 3);
  autoRun(db, 'r3', { outcome: 'requeued', version: 9 }, 6);
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, 9), true, 'unchanged since the last run: capped');
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, undefined), true, 'version unknown: nothing resets');
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, 10), false, 'bumped after the last run: fresh attempts');
  // Attempts after the bump count again from zero; Bullpen's own bumps inside each run never reset.
  autoRun(db, 'r4', { outcome: 'requeued', version: 12 }, 10);
  autoRun(db, 'r5', { outcome: 'requeued', version: 14 }, 12);
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, 14), false);
  autoRun(db, 'r6', { outcome: 'requeued', version: 16 }, 14);
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, 16), true);
});

test('a bump between one run\'s end and the next dispatch resets the runs before it', () => {
  const db = openDatabase(':memory:');
  autoRun(db, 'r1', { outcome: 'requeued', version: 3 }, 1);
  autoRun(db, 'r2', { outcome: 'blocked', version: 6 }, 3);
  // Someone changed the ticket (version 6 -> 7) before it was dispatched again.
  autoRun(db, 'r3', { outcome: 'requeued', version: 9 }, 7);
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, 9), false);
  autoRun(db, 'r4', { outcome: 'requeued', version: 11 }, 9);
  autoRun(db, 'r5', { outcome: 'requeued', version: 13 }, 11);
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, 13), true);
});

test('Kevin\'s own dispatches and dispatches older than 24 h never count', () => {
  const db = openDatabase(':memory:');
  for (let i = 0; i < 5; i += 1) {
    appendEvent(db, redactor, { actor: 'supervisor', kind: 'dispatch', project: 'bullpen', ticket: TICKET, directive: 0, payload: { runId: `k${i}`, auto: false } });
  }
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, 1), false);
  for (let i = 0; i < AUTO_DISPATCH_CAP; i += 1) autoRun(db, `a${i}`, { outcome: 'blocked', version: 1 });
  assert.equal(isAutoDispatchCapped(db, TICKET, new Date(NOW.getTime() + 25 * 60 * 60 * 1000), 1), false);
});
