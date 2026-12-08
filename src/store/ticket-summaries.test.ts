import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from './db.js';
import { MAX_WHAT_CHARS, recordTicketSummary, ticketSummary } from './ticket-summaries.js';

const NOW = new Date('2026-12-08T12:00:00Z');
const PREFIXES = ['BULLPEN', 'POUR'];

function record(db: ReturnType<typeof openDatabase>, what: string, why: string | undefined, runId = 'r1'): void {
  recordTicketSummary(db, { ticket: 'bullpen-71', runId, what, why, codePrefixes: PREFIXES, now: NOW });
}

test('BULLPEN-80: a run\'s plain what-and-why is stored as one clean line: no ticket codes, links, handles or quotes', () => {
  const cases: Array<[string, string | undefined, ReturnType<typeof ticketSummary>]> = [
    ['Simple tickets now run on Sonnet instead of Opus (BULLPEN-71).', 'To stretch the weekly usage budget.', { what: 'Simple tickets now run on Sonnet instead of Opus', why: 'to stretch the weekly usage budget' }],
    ['Fix "login"\n<b>now</b> after pour-9', '  ', { what: "Fix 'login' 'b'now'/b' after", why: undefined }],
    ['Names files in UTF-8 and SHA-256', undefined, { what: 'Names files in UTF-8 and SHA-256', why: undefined }],
    ['Safe tiny fix, approve at https://t.me/KegStampB0t or @KegStampB0t now', undefined, { what: 'Safe tiny fix, approve at or now', why: undefined }],
    ['BULLPEN-71', 'so it ships', undefined],
    ['x'.repeat(400), undefined, { what: `${'x'.repeat(MAX_WHAT_CHARS - 1)}…`, why: undefined }],
  ];
  for (const [what, why, expected] of cases) {
    const db = openDatabase(':memory:');
    record(db, what, why);
    assert.deepEqual(ticketSummary(db, 'BULLPEN-71'), expected, what);
  }
});

test('BULLPEN-80: a summary belongs to the run that wrote it; a later run replaces it, or removes it when nothing plain is left', () => {
  const db = openDatabase(':memory:');
  record(db, 'First try', 'to test', 'r1');
  assert.deepEqual(ticketSummary(db, 'BULLPEN-71', 'r1'), { what: 'First try', why: 'to test' });
  record(db, 'Second try', undefined, 'r2');
  assert.equal(ticketSummary(db, 'BULLPEN-71', 'r1'), undefined, 'not shown for an earlier run');
  assert.deepEqual(ticketSummary(db, 'BULLPEN-71'), { what: 'Second try', why: undefined });
  record(db, 'BULLPEN-71', undefined, 'r3');
  assert.equal(ticketSummary(db, 'BULLPEN-71'), undefined);
});
