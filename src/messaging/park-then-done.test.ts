import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { bullpenStatusPreface } from '../leon/status-preface.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { listRecentRuns } from '../store/runs.js';
import { buildBrief, buildDigest } from './brief.js';

/**
 * BULLPEN-51: a self-deploy that parked for Kevin's approval and then succeeded is done. Its park text must
 * not reach recent_runs, Leon's status preface or the brief (Leon told Kevin twice that BULLPEN-48 and 49
 * still waited for approval after both had deployed).
 */

const PARK_REASON = "self-deploy waiting for Kevin's approval (keg-stamper)";
const TZ = 'America/Toronto';
const SINCE = new Date('2026-12-04T13:00:00Z');
const NOW = new Date('2026-12-05T13:00:00Z');

function event(db: DatabaseSync, kind: 'run_start' | 'blocked' | 'done', ticket: string, payload: Record<string, unknown>, ts: string): void {
  db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, 'bullpen', ?, 'bullpen', ?, ?)").run(ts, kind, ticket, JSON.stringify(payload));
}

function parkedThenDone(db: DatabaseSync, runId: string, ticket: string): void {
  db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome) VALUES (?, 'bullpen', ?, 0, 'done', ?, ?, 'done')")
    .run(runId, ticket, '2026-12-04T14:00:00Z', '2026-12-04T16:00:00Z');
  event(db, 'run_start', ticket, { runId }, '2026-12-04T14:00:00Z');
  event(db, 'blocked', ticket, { runId, reason: PARK_REASON }, '2026-12-04T14:30:00Z');
  event(db, 'done', ticket, { runId, summary: 'deployed', evidence: { release_id: 'rel_1' } }, '2026-12-04T16:00:00Z');
}

function dbWithParkedThenDone(): DatabaseSync {
  const db = openDatabase(':memory:');
  parkedThenDone(db, 'run-48', 'BULLPEN-48');
  parkedThenDone(db, 'run-49', 'BULLPEN-49');
  return db;
}

function brief(db: DatabaseSync): string {
  return buildBrief({ db, since: SINCE, now: NOW, tz: TZ, readings: [], readyCount: undefined, held: [], openQuestions: 0, missingKegTokens: [] });
}

test('a run that parked for approval and then finished done has no park reason in recent_runs', () => {
  const runs = listRecentRuns(dbWithParkedThenDone(), { limit: 10 });
  assert.deepEqual(runs.map((run) => [run.ticket, run.outcome, run.reason]), [['BULLPEN-49', 'done', undefined], ['BULLPEN-48', 'done', undefined]]);
  assert.ok(runs.every((run) => !('reason' in run)));
});

test('a run that parked for approval and then finished done has no park reason in the status preface', () => {
  const preface = bullpenStatusPreface(dbWithParkedThenDone(), ['bullpen'], undefined, NOW);
  assert.match(preface, /"ticket":"BULLPEN-48"[^\n]*"outcome":"done"/);
  assert.doesNotMatch(preface, /approval|keg-stamper|"reason"/);
});

test('a run that parked for approval and then finished done is counted done only in the brief and digest', () => {
  const db = dbWithParkedThenDone();
  const text = brief(db);
  assert.match(text, /^Morning brief: nothing needs you\.$/m);
  assert.match(text, /^- bullpen: 2 tickets finished\.$/m);
  assert.doesNotMatch(text, /approval|keg-stamper|Stuck/);
  const digest = buildDigest({ db, since: SINCE, now: NOW, tz: TZ, readings: [], overflowUsd: 0 });
  assert.match(digest, /^Weekly digest: nothing needs you\.$/m);
  assert.match(digest, /^- bullpen: 2 tickets finished\.$/m);
  assert.doesNotMatch(digest, /approval|keg-stamper|Stuck/);
});

test('a done run whose done event was lost still shows no reason, since its outcome is done', () => {
  const db = openDatabase(':memory:');
  db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome) VALUES ('r', 'bullpen', 'BULLPEN-50', 0, 'done', 'a', 'b', 'done')").run();
  event(db, 'blocked', 'BULLPEN-50', { runId: 'r', reason: PARK_REASON }, '2026-12-04T14:30:00Z');
  assert.equal(listRecentRuns(db, { limit: 1 })[0]?.reason, undefined);
});

test('a reason logged after the done event (a later finalize error) is still shown', () => {
  const db = openDatabase(':memory:');
  db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome) VALUES ('r', 'bullpen', 'BULLPEN-50', 0, 'finalize_failed', 'a', 'b', 'finalize_failed')").run();
  event(db, 'blocked', 'BULLPEN-50', { runId: 'r', reason: PARK_REASON }, '2026-12-04T14:30:00Z');
  event(db, 'done', 'BULLPEN-50', { runId: 'r', summary: 'ok' }, '2026-12-04T15:00:00Z');
  appendEvent(db, new Redactor(), { actor: 'bullpen', kind: 'error', payload: { runId: 'r', message: 'workbench finalize failed: down' } });
  assert.equal(listRecentRuns(db, { limit: 1 })[0]?.reason, 'workbench finalize failed: down');
});

test('the brief lists a ticket blocked twice once, by its newest reason in plain words', () => {
  const db = openDatabase(':memory:');
  event(db, 'run_start', 'BULLPEN-40', { runId: 'a' }, '2026-12-04T14:00:00Z');
  event(db, 'blocked', 'BULLPEN-40', { runId: 'a', reason: 'the reviewer blocked the change', title: 'README section' }, '2026-12-04T14:30:00Z');
  event(db, 'run_start', 'BULLPEN-40', { runId: 'b' }, '2026-12-04T15:00:00Z');
  event(db, 'blocked', 'BULLPEN-40', { runId: 'b', reason: 'self-deploy failed: Keg refused (stale_base)' }, '2026-12-04T15:30:00Z');
  const text = brief(db);
  assert.equal(text, [
    'Morning brief: nothing needs you.',
    'Stuck, nothing for you to do:',
    '- bullpen: README section, main moved on before it could deploy.',
  ].join('\n'));
});

test('a ticket done in two runs is listed once', () => {
  const db = openDatabase(':memory:');
  event(db, 'run_start', 'BULLPEN-45', { runId: 'a' }, '2026-12-04T14:00:00Z');
  event(db, 'done', 'BULLPEN-45', { runId: 'a', summary: 'first', title: 'Fix login' }, '2026-12-04T14:30:00Z');
  event(db, 'run_start', 'BULLPEN-45', { runId: 'b' }, '2026-12-04T15:00:00Z');
  event(db, 'done', 'BULLPEN-45', { runId: 'b', summary: 'second', title: 'Fix login' }, '2026-12-04T15:30:00Z');
  assert.match(brief(db), /^- bullpen: Fix login\.$/m);
});

test('a ticket blocked again after a done is listed done and stuck', () => {
  const db = openDatabase(':memory:');
  event(db, 'run_start', 'BULLPEN-46', { runId: 'a' }, '2026-12-04T14:00:00Z');
  event(db, 'done', 'BULLPEN-46', { runId: 'a', summary: 'ok', title: 'Dark mode' }, '2026-12-04T14:30:00Z');
  event(db, 'blocked', 'BULLPEN-46', { runId: 'b', reason: 'tests fail' }, '2026-12-04T15:30:00Z');
  const text = brief(db);
  assert.match(text, /^- bullpen: Dark mode\.$/m);
  assert.match(text, /^- bullpen: Dark mode, tests failing\.$/m);
  assert.doesNotMatch(text, /BULLPEN-46|tests fail$/m);
});
