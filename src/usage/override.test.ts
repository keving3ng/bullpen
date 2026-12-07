import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TurnOrigin } from '../leon/turn-context.js';
import { mayOverrideUsage } from './override.js';

function kevin(text: string, tapped?: boolean): TurnOrigin {
  return { kind: 'kevin_telegram', messageId: 1, text, ...(tapped === undefined ? {} : { tapped }) };
}

test('only Kevin typing the ticket id and the limit can override', () => {
  assert.equal(mayOverrideUsage(kevin('please start BENCH-95 regardless of usage warning'), 'BENCH-95'), true);
  assert.equal(mayOverrideUsage(kevin('start bench-95 anyway'), 'BENCH-95'), true);
  assert.equal(mayOverrideUsage(kevin('start BENCH-95, ignore the usage warning'), 'BENCH-95'), true);
  assert.equal(mayOverrideUsage(kevin('start BENCH-95'), 'BENCH-95'), false);
  assert.equal(mayOverrideUsage(kevin("Don't start BENCH-95 anyway"), 'BENCH-95'), false);
  assert.equal(mayOverrideUsage(kevin('start BENCH-95, add a rate limit'), 'BENCH-95'), false);
  assert.equal(mayOverrideUsage(kevin('please start this ticket regardless of usage warning'), 'BENCH-95'), false);
  assert.equal(mayOverrideUsage(kevin('start BENCH-95 anyway'), 'BENCH-9'), false);
  assert.equal(mayOverrideUsage(kevin('start BENCH-95 anyway', true), 'BENCH-95'), false);
  assert.equal(mayOverrideUsage({ kind: 'heartbeat' }, 'BENCH-95'), false);
  assert.equal(mayOverrideUsage({ kind: 'system' }, 'BENCH-95'), false);
});
