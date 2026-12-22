import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DAILY_AUDIT_SCOPE, WEEKLY_AUDIT_SCOPE } from './phase.js';
import type { AuditScope } from './phase.js';
import { renderAuditReport } from './report.js';
import type { RunCoverage } from './coverage.js';
import type { Finding } from './report.js';

const NOW = new Date('2026-12-19T06:00:00.000Z');
const FULL: RunCoverage = { runsInWindow: 3, runsAvailable: 3, partial: false };
const FINDING: Finding = { title: 'Repeated dispatch failure', category: 'failure', evidence: [{ kind: 'run', ref: 'run-1' }], recommendation: 'Check the dispatch retry path.' };

test('BULLPEN-262: daily and weekly reports name their own cadence, window and distinct title', () => {
  const cases: Array<[AuditScope, string, string, string]> = [
    [DAILY_AUDIT_SCOPE, 'Bullpen daily self-audit 2026-12-18 to 2026-12-19', 'Daily automated review', 'over the last 24 hours'],
    [WEEKLY_AUDIT_SCOPE, 'Bullpen weekly self-audit 2026-12-12 to 2026-12-19', 'Weekly automated review', 'over the last 168 hours'],
  ];
  for (const [scope, title, header, window] of cases) {
    const report = renderAuditReport([FINDING], 0, NOW, scope, FULL);
    assert.equal(report.title, title, `title for ${scope.cadence}`);
    assert.ok(report.content.includes(header), `header for ${scope.cadence}`);
    assert.ok(report.content.includes(window), `window for ${scope.cadence}`);
  }
});

test('BULLPEN-262: a window with more runs than the read cap is flagged as partial coverage', () => {
  const cases: Array<[RunCoverage, string]> = [
    [FULL, 'the run read reached 3 of 3 runs in the window.'],
    [{ runsInWindow: 150, runsAvailable: 100, partial: true }, 'Partial coverage: runs beyond the read cap were not reviewed.'],
  ];
  for (const [coverage, expected] of cases) {
    const report = renderAuditReport([FINDING], 0, NOW, DAILY_AUDIT_SCOPE, coverage);
    assert.ok(report.content.includes(expected), expected);
  }
});
