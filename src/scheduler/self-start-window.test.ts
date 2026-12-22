import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { SELF_START_WINDOW_ENDS, SELF_START_GRANTS, selfStartWindowAllows, windowAllowsClaim } from './self-start-window.js';

const grant = SELF_START_GRANTS[0];
if (grant === undefined) throw new Error('the window has no grants');
const OPEN = new Date('2026-12-23T12:00:00Z');

test('BULLPEN-326: a granted ticket starts in the window only when unasked and no denial is recorded', () => {
  const cases: Array<[string, Parameters<typeof selfStartWindowAllows>[1]['status'], boolean, Date, boolean]> = [
    ['unasked, not denied', 'unasked', false, OPEN, true],
    ['open request: may hide a denial Bullpen has not read, so refused', 'waiting', false, OPEN, false],
    ['already approved', 'approved', false, OPEN, false],
    ['recorded denial', 'unasked', true, OPEN, false],
    ['after the window', 'unasked', false, SELF_START_WINDOW_ENDS, false],
  ];
  for (const [name, status, denied, now, expected] of cases) {
    assert.equal(selfStartWindowAllows(SELF_START_GRANTS, { id: grant.ticket, digest: grant.digest, status, denied }, now), expected, name);
  }
});

test('BULLPEN-326: a claimed window start is refused once the window closes, a denial is recorded, or the text no longer matches', () => {
  const claimed = SELF_START_GRANTS[0];
  if (claimed === undefined) throw new Error('the window has no grants');
  const before = new Date('2026-12-23T12:00:00Z');
  const cases: Array<[string, () => boolean, boolean]> = [
    ['in the window, granted text, no denial', () => windowAllowsClaim(openDatabase(':memory:'), { id: claimed.ticket, digest: claimed.digest }, before), true],
    ['window closed at claim', () => windowAllowsClaim(openDatabase(':memory:'), { id: claimed.ticket, digest: claimed.digest }, SELF_START_WINDOW_ENDS), false],
    ['text changed since the grant', () => windowAllowsClaim(openDatabase(':memory:'), { id: claimed.ticket, digest: 'changed' }, before), false],
    ['denial recorded', () => {
      const db = openDatabase(':memory:');
      appendEvent(db, new Redactor(), { actor: 'test', kind: 'ticket_start', ticket: claimed.ticket, payload: { request: 'r1', state: 'denied' } });
      return windowAllowsClaim(db, { id: claimed.ticket, digest: claimed.digest }, before);
    }, false],
  ];
  for (const [name, check, expected] of cases) assert.equal(check(), expected, name);
});
