import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SELF_START_WINDOW_ENDS, SELF_START_GRANTS, selfStartWindowAllows } from './self-start-window.js';

const grant = SELF_START_GRANTS[0];
if (grant === undefined) throw new Error('the window has no grants');
const OPEN = new Date('2026-12-23T12:00:00Z');

test('BULLPEN-326: a granted ticket starts in the window unless a denial is recorded; an open unanswered request does not block it', () => {
  const cases: Array<[string, Parameters<typeof selfStartWindowAllows>[1]['status'], boolean, Date, boolean]> = [
    ['unasked, not denied', 'unasked', false, OPEN, true],
    ['open unanswered request', 'waiting', false, OPEN, true],
    ['already approved', 'approved', false, OPEN, false],
    ['recorded denial', 'unasked', true, OPEN, false],
    ['open request and a denial', 'waiting', true, OPEN, false],
    ['after the window', 'unasked', false, SELF_START_WINDOW_ENDS, false],
  ];
  for (const [name, status, denied, now, expected] of cases) {
    assert.equal(selfStartWindowAllows(SELF_START_GRANTS, { id: grant.ticket, digest: grant.digest, status, denied }, now), expected, name);
  }
});
