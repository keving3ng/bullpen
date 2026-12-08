import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from './db.js';
import { MAX_WHAT_CHARS, recordTicketSummary, ticketSummary } from './ticket-summaries.js';

const NOW = new Date('2026-12-08T12:00:00Z');

test('BULLPEN-80: a run\'s plain what-and-why is stored as one clean line, without ticket codes, and a later run replaces it', () => {
  const cases: Array<[string, string | undefined, ReturnType<typeof ticketSummary>]> = [
    ['Simple tickets now run on Sonnet instead of Opus (BULLPEN-71).', 'To stretch the weekly usage budget.', { what: 'Simple tickets now run on Sonnet instead of Opus', why: 'to stretch the weekly usage budget' }],
    ['Fix "login"\n<b>now</b>', '  ', { what: "Fix 'login' 'b'now'/b'", why: undefined }],
    ['BULLPEN-71', 'so it ships', undefined],
    ['x'.repeat(400), undefined, { what: `${'x'.repeat(MAX_WHAT_CHARS - 1)}…`, why: undefined }],
  ];
  for (const [what, why, expected] of cases) {
    const db = openDatabase(':memory:');
    recordTicketSummary(db, 'bullpen-71', what, why, NOW);
    assert.deepEqual(ticketSummary(db, 'BULLPEN-71'), expected, what);
  }
  const db = openDatabase(':memory:');
  recordTicketSummary(db, 'BULLPEN-71', 'First try', 'to test', NOW);
  recordTicketSummary(db, 'BULLPEN-71', 'Second try', undefined, NOW);
  assert.deepEqual(ticketSummary(db, 'BULLPEN-71'), { what: 'Second try', why: undefined });
});
