import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { SELF_START_GRANTS, SELF_START_WINDOW_ENDS, selfStartWindowAllows, windowAllowsClaim, type SelfStartGrant, type WindowTicket } from './self-start-window.js';

function grantFor(ticket: string): SelfStartGrant {
  const grant = SELF_START_GRANTS.find((entry) => entry.ticket === ticket);
  if (grant === undefined) throw new Error(`${ticket} is not on the window list`);
  return grant;
}

const OPEN = new Date('2026-12-23T12:00:00Z');

function windowTicket(id: string, overrides: Partial<WindowTicket> = {}): WindowTicket {
  const grant = grantFor(id);
  return { id, digest: grant.digest, status: 'unasked', denied: false, labels: [], labelsUnreadable: undefined, ...overrides };
}

test('BULLPEN-326: a listed ticket with its real labels starts in the window', () => {
  const real: Array<[string, string[]]> = [
    ['BULLPEN-239', ['release-reviewer']],
    ['BULLPEN-252', ['release-finding']],
    ['BULLPEN-267', []],
    ['BULLPEN-271', ['modular-orchestration']],
  ];
  for (const [id, labels] of real) {
    assert.equal(selfStartWindowAllows(SELF_START_GRANTS, windowTicket(id, { labels }), OPEN), true, id);
  }
});

test('BULLPEN-326: the window refuses any ticket not on the list, whatever else holds', () => {
  assert.equal(selfStartWindowAllows(SELF_START_GRANTS, { id: 'BULLPEN-340', digest: grantFor('BULLPEN-239').digest, status: 'unasked', denied: false, labels: [] }, OPEN), false);
});

test('BULLPEN-326: the window refuses a shipped ticket (263) even with its own digest', () => {
  assert.equal(SELF_START_GRANTS.some((grant) => grant.ticket === 'BULLPEN-263'), false);
});

test('BULLPEN-326: the window refuses on the window end, a denial, an open request, a text change, a sensitive label, a human-held label and unreadable labels', () => {
  const cases: Array<[string, WindowTicket, Date, boolean]> = [
    ['window closed', windowTicket('BULLPEN-239'), SELF_START_WINDOW_ENDS, false],
    ['recorded denial', windowTicket('BULLPEN-239', { denied: true }), OPEN, false],
    ['open request, may hide a denial not yet read', windowTicket('BULLPEN-239', { status: 'waiting' }), OPEN, false],
    ['text changed since the grant', windowTicket('BULLPEN-239', { digest: 'changed' }), OPEN, false],
    ['sensitive label added after the grant', windowTicket('BULLPEN-239', { labels: ['secrets'] }), OPEN, false],
    ['human-held label added after the grant', windowTicket('BULLPEN-239', { labels: ['human-only'] }), OPEN, false],
    ['labels unreadable', windowTicket('BULLPEN-239', { labelsUnreadable: true }), OPEN, false],
  ];
  for (const [name, ticket, now, expected] of cases) {
    assert.equal(selfStartWindowAllows(SELF_START_GRANTS, ticket, now), expected, name);
  }
});

test('BULLPEN-326: a claimed window start is refused once the window closes, a denial is recorded, the text changed, or a sensitive or human-held label appears', () => {
  const claim = (fields: { labels?: string[]; labelsUnreadable?: true; digest?: string }, now: Date, record?: 'denied'): boolean => {
    const db = openDatabase(':memory:');
    if (record !== undefined) appendEvent(db, new Redactor(), { actor: 'test', kind: 'ticket_start', ticket: 'BULLPEN-239', payload: { request: 'r1', state: record } });
    return windowAllowsClaim(db, { id: 'BULLPEN-239', digest: fields.digest ?? grantFor('BULLPEN-239').digest, labels: fields.labels ?? [], labelsUnreadable: fields.labelsUnreadable }, now);
  };
  const cases: Array<[string, boolean, boolean]> = [
    ['in the window, granted text, no denial, no label change', true, claim({}, OPEN)],
    ['window closed at claim', false, claim({}, SELF_START_WINDOW_ENDS)],
    ['text changed since the grant', false, claim({ digest: 'changed' }, OPEN)],
    ['sensitive label added after the grant', false, claim({ labels: ['secrets'] }, OPEN)],
    ['human-held label added after the grant', false, claim({ labels: ['human-only'] }, OPEN)],
    ['labels unreadable at claim', false, claim({ labelsUnreadable: true }, OPEN)],
    ['denial recorded', false, claim({}, OPEN, 'denied')],
  ];
  for (const [name, expected, actual] of cases) assert.equal(actual, expected, name);
});
