import { test } from 'node:test';
import assert from 'node:assert/strict';
import { riskCategories } from './risk.js';

test('BULLPEN M1: a change to the side branch guards is reported as protected', () => {
  const paths = [
    'src/coordinator/side-branch.ts', 'src/coordinator/workflow-triggers.ts', 'src/infra-branches.ts',
    'src/coordinator/guarded-delivery.ts', 'src/coordinator/supervisor.ts', 'src/config.ts',
  ];
  for (const path of paths) {
    const diff = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`;
    assert.equal(riskCategories(diff).length, 1, path);
  }
});
