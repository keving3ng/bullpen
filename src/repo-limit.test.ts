import { test } from 'node:test';
import assert from 'node:assert/strict';
import { repoFull } from './repo-limit.js';

test('FIX1-NOCAP: bullpen fills the run ceiling like any other repo', () => {
  const ceiling = 4;
  for (const project of ['bullpen', 'overpour']) {
    assert.equal(repoFull(project, Array.from({ length: ceiling - 1 }, () => project), ceiling), false, `${project}: below the ceiling`);
    assert.equal(repoFull(project, Array.from({ length: ceiling }, () => project), ceiling), true, `${project}: at the ceiling`);
  }
});
