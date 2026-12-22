import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectivePerRepoRuns, repoFull, repoRunLimit } from './repo-limit.js';

test('BULLPEN-298: bullpen keeps one run whatever the per-repo limit, other repos follow it', () => {
  assert.equal(repoRunLimit('bullpen', 4), 1);
  assert.equal(repoRunLimit('overpour', 4), 4);
  assert.equal(repoFull('bullpen', ['bullpen'], 4), true);
  assert.equal(repoFull('overpour', ['overpour', 'overpour'], 3), false);
  assert.equal(repoFull('overpour', ['overpour', 'overpour', 'overpour'], 3), true);
});

test('BULLPEN-305: the per-repo limit follows the current ceiling, capped by the configured value', () => {
  assert.equal(effectivePerRepoRuns(5, 5), 5);
  assert.equal(effectivePerRepoRuns(5, 1), 1);
  assert.equal(effectivePerRepoRuns(2, 5), 2);
});
