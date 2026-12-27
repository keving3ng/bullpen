import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isWaitingStatus } from './findings-lifecycle.js';

test('BULLPEN-340: a linked ticket status that differs only in case still counts as waiting', () => {
  for (const [status, waiting] of [['Blocked', true], ['In_Review', true], ['ready', false]] as const) assert.equal(isWaitingStatus(status), waiting, status);
});
