import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../store/db.js';
import { findingCounts, findingFingerprint, recordFilingFindings, resolveFinding } from './findings-lifecycle.js';
import type { Finding } from './report.js';

const NOW = new Date('2026-12-19T06:00:00.000Z');
const LATER = new Date('2026-12-20T06:00:00.000Z');
const NONE: ReadonlySet<string> = new Set();

function finding(title: string, category: Finding['category'] = 'failure'): Finding {
  return { title, category, evidence: [{ kind: 'run', ref: 'run-1' }], recommendation: 'Check it.' };
}

function openTestDb() {
  return openDatabase(join(mkdtempSync(join(tmpdir(), 'bullpen-findings-')), 'bullpen.db'));
}

test('BULLPEN-262: the same finding keeps one identity across wording case and punctuation', () => {
  const cases: Array<[string, string, boolean]> = [
    ['Repeated dispatch failure', 'repeated dispatch failure', true],
    ['Repeated dispatch failure!', 'Repeated   dispatch failure', true],
    ['Repeated dispatch failure', 'Repeated dispatch failures', false],
  ];
  for (const [first, second, same] of cases) {
    const identical = findingFingerprint(finding(first)) === findingFingerprint(finding(second));
    assert.equal(identical, same, `${first} vs ${second}`);
  }
  assert.notEqual(findingFingerprint(finding('Stale lock', 'failure')), findingFingerprint(finding('Stale lock', 'friction')), 'category is part of identity');
});

test('BULLPEN-262: a finding is new when first filed, open when a later report repeats it', () => {
  const db = openTestDb();
  recordFilingFindings(db, [finding('Stale lock')], NOW, 'doc-1', NONE);
  assert.deepEqual(findingCounts(db), { new: 1, open: 0, resolved: 0, reopened: 0, waiting: 0 }, 'after first report');
  recordFilingFindings(db, [finding('stale lock')], LATER, 'doc-2', NONE);
  assert.deepEqual(findingCounts(db), { new: 0, open: 1, resolved: 0, reopened: 0, waiting: 0 }, 'after repeat');
});

test('BULLPEN-262: a repeat within one report counts once', () => {
  const db = openTestDb();
  recordFilingFindings(db, [finding('Stale lock'), finding('stale lock')], NOW, 'doc-1', NONE);
  assert.deepEqual(findingCounts(db), { new: 1, open: 0, resolved: 0, reopened: 0, waiting: 0 });
});

test('BULLPEN-262: a resolved finding reopens when a later report repeats it, and resolving needs a verification reference', () => {
  const db = openTestDb();
  const stale = finding('Stale lock');
  recordFilingFindings(db, [stale], NOW, 'doc-1', NONE);
  assert.throws(() => resolveFinding(db, findingFingerprint(stale), LATER, ' '), /verification reference/, 'blank reference refused');
  assert.equal(resolveFinding(db, findingFingerprint(stale), LATER, 'BULLPEN-262'), true);
  assert.deepEqual(findingCounts(db), { new: 0, open: 0, resolved: 1, reopened: 0, waiting: 0 }, 'after resolve');
  recordFilingFindings(db, [stale], LATER, 'doc-2', NONE);
  assert.deepEqual(findingCounts(db), { new: 0, open: 0, resolved: 0, reopened: 1, waiting: 0 }, 'after repeat');
});

test('BULLPEN-300: a finding whose linked ticket is waiting shows as waiting, and not as new', () => {
  const db = openTestDb();
  const stuck = finding('Dispatch retry loop');
  recordFilingFindings(db, [stuck, finding('Stale lock')], NOW, 'doc-1', new Set([findingFingerprint(stuck)]));
  assert.deepEqual(findingCounts(db), { new: 1, open: 0, resolved: 0, reopened: 0, waiting: 1 });
});
