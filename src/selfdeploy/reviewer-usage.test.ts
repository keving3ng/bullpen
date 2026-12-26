import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewerUsageLine, reviewerUsageRows } from './reviewer-usage.js';

const STDOUT = JSON.stringify({
  result: 'the whole review text', session_id: 's-1', total_cost_usd: 1.5,
  modelUsage: { opus: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4 } },
});

test('BULLPEN-543: a reviewer call becomes one usage row, without the review text', () => {
  const line = reviewerUsageLine(STDOUT) ?? '';
  assert.doesNotMatch(line, /review text/);
  const rows = reviewerUsageRows(['noise', line, 'reviewer usage: not json', 'more'].join('\n'), '2026-12-25T00:00:00Z');
  assert.deepEqual(rows.map((row) => [row.source, row.sessionId, row.estimatedCostUsd, row.model, row.inputTokens, row.cacheWriteTokens]), [['release_reviewer', 's-1', 1.5, 'opus', 1, 4]]);
});

test('BULLPEN-543: output that is not a claude result prints no usage line', () => {
  assert.equal(reviewerUsageLine('claude exited early'), undefined);
});
