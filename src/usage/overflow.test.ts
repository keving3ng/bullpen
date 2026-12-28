import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../store/db.js';
import { creditWindow } from './credit-window.js';
import { failoverStatusLine, tierVerdict } from './failover.js';
import type { FailoverCaps } from './failover.js';
import { isCreditExhausted, markCreditExhausted, markSpendLimited } from './failover-switches.js';
import { overflowCapLoggedThisMonth, overflowSpentSince, overflowSpentThisMonth, remainingRunBudgetUsd, runBudgetUsd } from './overflow.js';

const TORONTO = 'America/Toronto';
const NOW = new Date('2026-12-15T12:00:00Z');
const TORONTO_NOVEMBER = '2026-12-01T03:00:00Z';
const TORONTO_DECEMBER = '2026-12-01T06:00:00Z';

function insertEvent(db: DatabaseSync, ts: string, kind: string, payload: Record<string, unknown>): void {
  db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'bullpen', ?, ?)").run(ts, kind, JSON.stringify(payload));
}

test('monthly overflow spend uses the BULLPEN_TZ local month and counts each provider apart (none = anthropic, BULLPEN-159)', () => {
  const db = openDatabase(':memory:');
  insertEvent(db, TORONTO_NOVEMBER, 'overflow_run', { runId: 'a', costUsd: 7 });
  insertEvent(db, TORONTO_DECEMBER, 'overflow_run', { runId: 'b', costUsd: 5 });
  insertEvent(db, TORONTO_DECEMBER, 'overflow_run', { runId: 'c', costUsd: null });
  insertEvent(db, TORONTO_DECEMBER, 'overflow_run', { runId: 'd', provider: 'anthropic', costUsd: 1 });
  insertEvent(db, TORONTO_DECEMBER, 'overflow_run', { runId: 'e', provider: 'openrouter', costUsd: 4 });
  insertEvent(db, TORONTO_DECEMBER, 'error', { stage: 'overflow_cap', costUsd: 100 });
  assert.equal(overflowSpentThisMonth(db, NOW, TORONTO, 'anthropic', { resetDay: 1 }), 6);
  assert.equal(overflowSpentThisMonth(db, NOW, 'UTC', 'anthropic', { resetDay: 1 }), 13);
  assert.equal(overflowSpentThisMonth(db, NOW, TORONTO, 'openrouter', { resetDay: 1 }), 4);
});

test('the overflow_cap event is found only in its BULLPEN_TZ local month', () => {
  const db = openDatabase(':memory:');
  insertEvent(db, TORONTO_NOVEMBER, 'error', { stage: 'overflow_cap' });
  insertEvent(db, TORONTO_DECEMBER, 'error', { stage: 'overflow_key' });
  assert.equal(overflowCapLoggedThisMonth(db, NOW, TORONTO, 'anthropic', { resetDay: 1 }), false);
  assert.equal(overflowCapLoggedThisMonth(db, NOW, 'UTC', 'anthropic', { resetDay: 1 }), true);
  insertEvent(db, TORONTO_DECEMBER, 'error', { stage: 'overflow_cap' });
  assert.equal(overflowCapLoggedThisMonth(db, NOW, TORONTO, 'anthropic', { resetDay: 1 }), true);
  assert.equal(overflowCapLoggedThisMonth(db, NOW, TORONTO, 'openrouter', { resetDay: 1 }), false);
});

test('a run budget is min($10, what is left of the month); a retry gets what is left of it, in whole cents', () => {
  const cases: [number, number, number][] = [[25, 0, 10], [25, 20, 5], [25, 24.999, 0], [100, 150, -50]];
  for (const [cap, spent, expected] of cases) assert.equal(runBudgetUsd(cap, spent), expected, `cap ${cap} spent ${spent}`);
  assert.equal(remainingRunBudgetUsd(10, 3.2), 6.8);
  assert.equal(remainingRunBudgetUsd(5, 5.5), -0.5);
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
    assert.equal(overflowSpentThisMonth(after, NOW, TORONTO, 'anthropic', { resetDay: 1 }), 13);
    after.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BULLPEN-171: the credit window runs from the reset day to the day before it next month, in BULLPEN_TZ', () => {
  const cases: Array<[string, string, number, string, string]> = [
    ['2026-12-18T04:59:00Z', TORONTO, 18, '2026-11-18', '2026-12-17'],
    ['2026-12-18T05:00:00Z', TORONTO, 18, '2026-12-18', '2027-01-17'],
    ['2026-12-18T04:59:00Z', 'UTC', 18, '2026-12-18', '2027-01-17'],
    ['2027-02-10T12:00:00Z', TORONTO, 18, '2027-01-18', '2027-02-17'],
    ['2027-03-05T12:00:00Z', TORONTO, 28, '2027-02-28', '2027-03-27'],
    ['2028-02-29T12:00:00Z', TORONTO, 1, '2028-02-01', '2028-02-29'],
    ['2027-02-28T12:00:00Z', TORONTO, 1, '2027-02-01', '2027-02-28'],
    ['2026-12-31T12:00:00Z', TORONTO, 1, '2026-12-01', '2026-12-31'],
    ['2027-01-05T12:00:00Z', TORONTO, 18, '2026-12-18', '2027-01-17'],
  ];
  for (const [at, tz, resetDay, from, to] of cases) {
    const window = creditWindow(new Date(at), tz, resetDay);
    assert.deepEqual({ from: window.from, to: window.to }, { from, to }, `${at} ${tz} day ${resetDay}`);
  }
  assert.equal(creditWindow(new Date('2026-12-15T12:00:00Z'), TORONTO, 1).key, '2026-12');
});

test('BULLPEN-171: the API-credit cap and "credit used up" mark last until the reset day, not the 1st', () => {
  const caps: FailoverCaps = { apiCreditMonthlyUsd: 100, openrouterMonthlyUsd: 25, apiCreditResetDay: 18 };
  const db = openDatabase(':memory:');
  insertEvent(db, '2026-11-20T15:00:00Z', 'overflow_run', { runId: 'a', costUsd: 40 });
  insertEvent(db, '2026-12-13T15:00:00Z', 'overflow_run', { runId: 'b', costUsd: 60 });
  const verdict = (at: string): ReturnType<typeof tierVerdict> => tierVerdict({ db, caps, provider: 'anthropic', purpose: 'essential', now: new Date(at), tz: TORONTO });
  assert.deepEqual(verdict('2026-12-18T04:59:00Z'), { open: false, closed: 'cap_reached', spentUsd: 100, capUsd: 100 }, 'Dec 17, 23:59 local');
  assert.deepEqual(verdict('2026-12-18T05:00:00Z'), { open: true, budgetUsd: 10 }, 'Dec 18, 00:00 local');
  assert.equal(tierVerdict({ db, caps, provider: 'openrouter', purpose: 'ticket', now: new Date('2026-12-15T12:00:00Z'), tz: TORONTO }).open, true);

  markCreditExhausted(db, 'anthropic', new Date('2027-01-02T12:00:00Z'));
  assert.deepEqual(verdict('2027-01-18T04:59:00Z'), { open: false, closed: 'credit_exhausted', spentUsd: 0, capUsd: 100 }, 'Jan 17 local');
  assert.equal(verdict('2027-01-18T05:00:00Z').open, true, 'Jan 18 local');

  assert.equal(
    failoverStatusLine(db, caps, new Date('2026-12-15T12:00:00Z'), TORONTO),
    'Backup billing: API credit on, $100.00 of $100.00 since Nov 18 (renews Dec 18); OpenRouter on, $0.00 of $25.00 this month.',
  );

  const closedOn = (day: string, resetDay: number): boolean => isCreditExhausted(db, 'anthropic', new Date(`${day}T17:00:00Z`), TORONTO, { resetDay });
  markCreditExhausted(db, 'anthropic', new Date('2026-12-10T12:00:00Z'));
  assert.deepEqual([closedOn('2026-12-15', 1), closedOn('2026-12-15', 18), closedOn('2026-12-18', 18)], [true, true, false]);
  db.exec("UPDATE failover_switches SET exhausted_month = '2026-12'");
  assert.deepEqual([closedOn('2026-12-31', 1), closedOn('2027-01-01', 1), closedOn('2026-12-15', 18), closedOn('2026-12-18', 18)], [true, false, true, false]);
});

test('BULLPEN-654: a correction written this month stays in the month of the charge it replaces', () => {
  const db = openDatabase(':memory:');
  insertEvent(db, TORONTO_NOVEMBER, 'overflow_run', { runId: 'recent', costUsd: 10 });
  insertEvent(db, '2026-10-20T12:00:00Z', 'overflow_run', { runId: 'older-than-lookback', costUsd: 10 });
  insertEvent(db, TORONTO_DECEMBER, 'overflow_run', { runId: 'recent', costUsd: 4, reconciled: true });
  insertEvent(db, TORONTO_DECEMBER, 'overflow_run', { runId: 'older-than-lookback', costUsd: 3, reconciled: true });
  assert.equal(overflowSpentThisMonth(db, NOW, TORONTO, 'anthropic', { resetDay: 1 }), 0);
  assert.equal(overflowSpentSince(db, new Date(TORONTO_DECEMBER), NOW), 0);
  assert.equal(overflowSpentSince(db, new Date('2026-11-01T00:00:00Z'), NOW), 4);
});

test('BULLPEN-697: the grant window ends at its instant, then runs by calendar months, and old spend and marks stay in their window', () => {
  const grant = { start: new Date('2026-10-01T00:00:00Z'), end: new Date('2027-01-27T15:55:00Z') };
  const caps: FailoverCaps = { apiCreditMonthlyUsd: 133.73, openrouterMonthlyUsd: 25, apiCreditGrant: grant };
  const db = openDatabase(':memory:');
  insertEvent(db, '2026-10-02T12:00:00Z', 'overflow_run', { runId: 'early', costUsd: 130 });
  insertEvent(db, '2027-01-27T15:54:00Z', 'overflow_run', { runId: 'last', costUsd: 3 });
  markCreditExhausted(db, 'anthropic', new Date('2027-01-27T15:54:00Z'));
  const verdict = (at: string): ReturnType<typeof tierVerdict> => tierVerdict({ db, caps, provider: 'anthropic', purpose: 'essential', now: new Date(at), tz: TORONTO });
  assert.deepEqual(verdict('2027-01-27T15:54:59Z'), { open: false, closed: 'credit_exhausted', spentUsd: 133, capUsd: 133.73 });
  assert.deepEqual(verdict('2027-01-27T15:55:00Z'), { open: true, budgetUsd: 10 });
  insertEvent(db, '2027-02-01T12:00:00Z', 'overflow_run', { runId: 'next', costUsd: 130 });
  assert.equal(overflowSpentThisMonth(db, new Date('2027-02-27T15:54:00Z'), TORONTO, 'anthropic', { resetDay: 1, grant }), 130);
  assert.equal(overflowSpentThisMonth(db, new Date('2027-02-27T15:55:00Z'), TORONTO, 'anthropic', { resetDay: 1, grant }), 0);
});

test('BULLPEN-697: the /apicredit status names the reserve, the grant end and a monthly-limit block', () => {
  const grant = { start: new Date('2026-12-27T00:00:00Z'), end: new Date('2027-01-27T15:55:00Z') };
  const caps: FailoverCaps = { apiCreditMonthlyUsd: 133.73, openrouterMonthlyUsd: 25, apiCreditGrant: grant, apiCreditReserveUsd: 40 };
  const db = openDatabase(':memory:');
  const now = new Date('2026-12-28T17:00:00Z');
  markSpendLimited(db, 'anthropic', now);
  assert.equal(
    failoverStatusLine(db, caps, now, TORONTO),
    'Backup billing: API credit on but blocked by the monthly spend limit until Jan 1, $0.00 of $133.73 since Dec 26 (grant ends Jan 27), $40.00 of it kept for essentials; OpenRouter on, $0.00 of $25.00 this month.',
  );
});
