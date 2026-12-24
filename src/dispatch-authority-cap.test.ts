import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { AUTO_DISPATCH_CAP, isAutoDispatchCapped } from './dispatch-authority.js';
import { openDatabase } from './store/db.js';
import { appendEvent } from './store/events.js';
import { Redactor } from './store/redact.js';
import { noteOwnVersion } from './store/ticket-versions.js';

const NOW = new Date();
const TICKET = 'BULLPEN-43';
const redactor = new Redactor();

/**
 * One autonomous dispatch as the supervisor logs it (with the version it read and whether that was a reset), its runs
 * row, and when it ended its outcome; `ownAfter` is the version Bullpen's own writes during the run left the ticket at.
 */
function autoRun(db: DatabaseSync, runId: string, options: { outcome?: string; dispatchedAt?: number; reset?: boolean; ownAfter?: number } = {}): void {
  db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at) VALUES (?, 'bullpen', ?, 0, 'running', ?)")
    .run(runId, TICKET, NOW.toISOString());
  const version = options.dispatchedAt === undefined ? {} : { version: options.dispatchedAt, reset: options.reset ?? false };
  appendEvent(db, redactor, { actor: 'supervisor', kind: 'dispatch', project: 'bullpen', ticket: TICKET, directive: 0, payload: { runId, auto: true, ...version } });
  if (options.ownAfter !== undefined) noteOwnVersion(db, TICKET, options.ownAfter, NOW);
  if (options.outcome === undefined) return;
  db.prepare("UPDATE runs SET status = 'ended', outcome = ?, ended_at = ? WHERE id = ?").run(options.outcome, NOW.toISOString(), runId);
}

test('runs that ended claim_failed or setup_failed never count toward the cap', () => {
  const db = openDatabase(':memory:');
  for (let i = 0; i < 6; i += 1) autoRun(db, `claim-${i}`, { outcome: 'claim_failed' });
  for (let i = 0; i < 6; i += 1) autoRun(db, `setup-${i}`, { outcome: 'setup_failed' });
  for (let i = 0; i < 6; i += 1) autoRun(db, `ship-${i}`, { outcome: 'stopped_for_release' });
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, undefined), false, 'BULLPEN-430: nor does a run /ship now stopped');
  // Started runs still count, alongside the failures.
  for (let i = 1; i < AUTO_DISPATCH_CAP; i += 1) autoRun(db, `blocked-${i}`, { outcome: 'blocked' });
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, undefined), false);
  autoRun(db, 'blocked-last', { outcome: 'blocked' });
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, undefined), true);
});

test('BULLPEN-316: runs that refuse after the claim still count toward the cap, since they claim and release each beat', () => {
  for (const outcome of ['start_text_changed', 'human_only', 'project_paused', 'wrong_project']) {
    const db = openDatabase(':memory:');
    for (let i = 0; i < AUTO_DISPATCH_CAP; i += 1) autoRun(db, `${outcome}-${i}`, { outcome });
    assert.equal(isAutoDispatchCapped(db, TICKET, NOW, undefined), true, outcome);
  }
});

test('Bullpen\'s own writes during failed runs never reset the count', () => {
  const db = openDatabase(':memory:');
  // Started runs and setup failures interleaved; each run's claim and closing write bump the version (Bullpen's own).
  autoRun(db, 'r1', { outcome: 'blocked', dispatchedAt: 1, ownAfter: 3 });
  autoRun(db, 'f1', { outcome: 'setup_failed', dispatchedAt: 4, ownAfter: 6 });
  autoRun(db, 'r2', { outcome: 'requeued', dispatchedAt: 6, ownAfter: 8 });
  autoRun(db, 'f2', { outcome: 'setup_failed', dispatchedAt: 8, ownAfter: 10 });
  autoRun(db, 'r3', { outcome: 'requeued', dispatchedAt: 10, ownAfter: 12 });
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, 12), true);
});

test('a run still going counts', () => {
  const db = openDatabase(':memory:');
  autoRun(db, 'r1', { outcome: 'blocked' });
  autoRun(db, 'r2', { outcome: 'requeued' });
  autoRun(db, 'r3');
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, undefined), true);
});

test('a version bump past Bullpen\'s own last write resets the count', () => {
  const db = openDatabase(':memory:');
  autoRun(db, 'r1', { outcome: 'requeued', dispatchedAt: 1, ownAfter: 3 });
  autoRun(db, 'r2', { outcome: 'requeued', dispatchedAt: 3, ownAfter: 6 });
  autoRun(db, 'r3', { outcome: 'requeued', dispatchedAt: 6, ownAfter: 9 });
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, 9), true, 'unchanged since Bullpen\'s last write: capped');
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, undefined), true, 'version unknown: nothing resets');
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, 10), false, 'bumped by someone else: fresh attempts');
  // Leon commenting or editing is Bullpen's own write: it moves the version Bullpen left, so it lifts nothing.
  noteOwnVersion(db, TICKET, 10, NOW);
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, 10), true);
});

test('a dispatch marked reset counts from itself on', () => {
  const db = openDatabase(':memory:');
  autoRun(db, 'r1', { outcome: 'requeued', dispatchedAt: 1, ownAfter: 3 });
  autoRun(db, 'r2', { outcome: 'blocked', dispatchedAt: 3, ownAfter: 6 });
  // Someone else changed the ticket (6 -> 7) before it was dispatched again.
  autoRun(db, 'r3', { outcome: 'requeued', dispatchedAt: 7, reset: true, ownAfter: 9 });
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, 9), false);
  autoRun(db, 'r4', { outcome: 'requeued', dispatchedAt: 9, ownAfter: 11 });
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, 11), false);
  autoRun(db, 'r5', { outcome: 'requeued', dispatchedAt: 11, ownAfter: 13 });
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, 13), true);
});

test('Kevin\'s own dispatches and dispatches older than 24 h never count', () => {
  const db = openDatabase(':memory:');
  for (let i = 0; i < 5; i += 1) {
    appendEvent(db, redactor, { actor: 'supervisor', kind: 'dispatch', project: 'bullpen', ticket: TICKET, directive: 0, payload: { runId: `k${i}`, auto: false } });
  }
  assert.equal(isAutoDispatchCapped(db, TICKET, NOW, undefined), false);
  for (let i = 0; i < AUTO_DISPATCH_CAP; i += 1) autoRun(db, `a${i}`, { outcome: 'blocked' });
  assert.equal(isAutoDispatchCapped(db, TICKET, new Date(NOW.getTime() + 25 * 60 * 60 * 1000), undefined), false);
});
