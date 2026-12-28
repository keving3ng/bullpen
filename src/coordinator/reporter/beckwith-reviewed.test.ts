import assert from 'node:assert/strict';
import { test } from 'node:test';
import { beckwithNamesOf } from './beckwith-projects.js';

test('BULLPEN-688: bullpen and workbench join beckwith only once beckwith has a project', () => {
  assert.deepEqual(beckwithNamesOf([]), []);
  assert.deepEqual(beckwithNamesOf(['gauntlet', 'bullpen']), ['gauntlet', 'bullpen', 'workbench']);
});
