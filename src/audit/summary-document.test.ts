import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../store/db.js';
import { publishSummaryDocument, renderSummaryContent, SUMMARY_TITLE } from './summary-document.js';
import type { SummaryWorkbench } from './summary-document.js';

const NOW = new Date('2026-12-19T06:00:00.000Z');
const COUNTS = { new: 1, open: 2, resolved: 0, reopened: 0, waiting: 0 };
const COVERAGE = { runsInWindow: 150, runsAvailable: 100, partial: true };

interface FakeCalls {
  created: number;
  updates: Array<{ id: string; version: number }>;
  submits: Array<{ id: string; version: number; revision: number; routine: boolean | undefined }>;
}

function fakeWorkbench(calls: FakeCalls): SummaryWorkbench {
  return {
    createDocument: async () => {
      calls.created += 1;
      return { id: 'doc-summary', version: 1, revision: 1 };
    },
    updateDocument: async (id, input) => {
      calls.updates.push({ id, version: input.version });
      return { id, version: input.version + 1, revision: 1 };
    },
    submitDocument: async (id, version, revision, options) => {
      calls.submits.push({ id, version, revision, routine: options?.routine });
    },
  };
}

test('BULLPEN-301: the summary carries counts and coverage but no finding text, and is created once then updated in place', async () => {
  const content = renderSummaryContent(COUNTS, COVERAGE, NOW);
  assert.ok(content.includes('"partial": true'), 'coverage flag is structured');
  assert.ok(!content.includes('Repeated dispatch'), 'no finding titles');

  const db = openDatabase(join(mkdtempSync(join(tmpdir(), 'bullpen-summary-')), 'bullpen.db'));
  const calls: FakeCalls = { created: 0, updates: [], submits: [] };
  const workbench = fakeWorkbench(calls);
  await publishSummaryDocument(db, workbench, 'bullpen', content);
  await publishSummaryDocument(db, workbench, 'bullpen', content);
  assert.equal(calls.created, 1, 'created on the first run only');
  assert.deepEqual(calls.updates, [{ id: 'doc-summary', version: 1 }], 'updated in place from the stored version');
  assert.deepEqual(calls.submits.map((submit) => submit.routine), [true, true], 'published without review each run');
  assert.equal(calls.submits[0]?.id, 'doc-summary');
});

test('BULLPEN-301: the summary title is stable', () => {
  assert.equal(SUMMARY_TITLE, 'Bullpen self-audit lifecycle summary');
});
