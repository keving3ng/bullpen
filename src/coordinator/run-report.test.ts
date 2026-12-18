import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentRunReport } from './run-report.js';

const TALLY = { runId: 'run-9', ticketId: 'BENCH-1', turns: 4, toolCalls: 7, succeeded: true, startedAtMs: 1797000000000, endedAtMs: 1797000012500 };

test('BULLPEN-222: a finished run reports its id as the run key, its counts, a succeeded outcome and seconds', () => {
  assert.deepEqual(agentRunReport(TALLY), {
    runKey: 'run-9', taskId: 'BENCH-1', turns: 4, toolCalls: 7, outcome: 'succeeded', durationSeconds: 12.5, startedAt: 1797000000,
  });
});

test('BULLPEN-222: a run that did not finish done is reported as failed', () => {
  assert.equal(agentRunReport({ ...TALLY, succeeded: false }).outcome, 'failed');
});

test('BULLPEN-222: a clock that runs backwards reports no duration, never a negative one', () => {
  assert.equal(agentRunReport({ ...TALLY, endedAtMs: TALLY.startedAtMs - 1000 }).durationSeconds, 0);
});
