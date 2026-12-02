import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../store/db.js';
import { overflowCapLoggedThisMonth, overflowSpentThisMonth, remainingRunBudgetUsd } from './overflow.js';

const TORONTO = 'America/Toronto';
const NOW = new Date('2026-12-15T12:00:00Z');
/** Nov 30, 22:00 in Toronto (UTC-5): last month there, this month in UTC. */
const TORONTO_NOVEMBER = '2026-12-01T03:00:00Z';
/** Dec 1, 01:00 in Toronto: this month everywhere. */
const TORONTO_DECEMBER = '2026-12-01T06:00:00Z';

function insertEvent(db: DatabaseSync, ts: string, kind: string, payload: Record<string, unknown>): void {
  db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'bullpen', ?, ?)").run(ts, kind, JSON.stringify(payload));
}

test('monthly overflow spend uses the BULLPEN_TZ local month', () => {
  const db = openDatabase(':memory:');
  insertEvent(db, TORONTO_NOVEMBER, 'overflow_run', { runId: 'a', costUsd: 7 });
  insertEvent(db, TORONTO_DECEMBER, 'overflow_run', { runId: 'b', costUsd: 5 });
  insertEvent(db, TORONTO_DECEMBER, 'overflow_run', { runId: 'c', costUsd: null });
  insertEvent(db, TORONTO_DECEMBER, 'error', { stage: 'overflow_cap', costUsd: 100 });
  assert.equal(overflowSpentThisMonth(db, NOW, TORONTO), 5);
  assert.equal(overflowSpentThisMonth(db, NOW, 'UTC'), 12);
});

test('the overflow_cap event is found only in its BULLPEN_TZ local month', () => {
  const db = openDatabase(':memory:');
  insertEvent(db, TORONTO_NOVEMBER, 'error', { stage: 'overflow_cap' });
  insertEvent(db, TORONTO_DECEMBER, 'error', { stage: 'overflow_key' });
  assert.equal(overflowCapLoggedThisMonth(db, NOW, TORONTO), false);
  assert.equal(overflowCapLoggedThisMonth(db, NOW, 'UTC'), true);
  insertEvent(db, TORONTO_DECEMBER, 'error', { stage: 'overflow_cap' });
  assert.equal(overflowCapLoggedThisMonth(db, NOW, TORONTO), true);
});

test('remaining run budget is what is left of $10, rounded down to cents', () => {
  assert.equal(remainingRunBudgetUsd(0), 10);
  assert.equal(remainingRunBudgetUsd(3.2), 6.8);
  assert.equal(remainingRunBudgetUsd(10.5), -0.5);
});

test('a reservation without a final cost counts $10 after reopening the DB; a final cost replaces it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-overflow-'));
  try {
    const path = join(dir, 'bullpen.db');
    const before = openDatabase(path);
    insertEvent(before, TORONTO_DECEMBER, 'overflow_run', { runId: 'crashed', costUsd: 10, reserved: true });
    insertEvent(before, TORONTO_DECEMBER, 'overflow_run', { runId: 'finished', costUsd: 10, reserved: true });
    insertEvent(before, TORONTO_DECEMBER, 'overflow_run', { runId: 'finished', costUsd: 3 });
    before.close();
    const after = openDatabase(path);
    assert.equal(overflowSpentThisMonth(after, NOW, TORONTO), 13);
    after.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
