import { test } from 'node:test';
import assert from 'node:assert/strict';
import { repoFull, repoRunLimit } from './repo-limit.js';

test('BULLPEN-297: bullpen keeps one run whatever the per-repo limit, other repos follow it', () => {
  assert.equal(repoRunLimit('bullpen', 4), 1);
  assert.equal(repoRunLimit('overpour', 4), 4);
  assert.equal(repoFull('bullpen', ['bullpen'], 4), true);
  assert.equal(repoFull('overpour', ['overpour', 'overpour'], 3), false);
  assert.equal(repoFull('overpour', ['overpour', 'overpour', 'overpour'], 3), true);
});
