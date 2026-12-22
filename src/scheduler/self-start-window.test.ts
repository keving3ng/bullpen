import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { SELF_START_GRANTS, SELF_START_WINDOW_ENDS, selfStartWindowAllows, windowAllowsClaim, type SelfStartGrant, type WindowTicket } from './self-start-window.js';

function firstGrant(): SelfStartGrant {
  const first = SELF_START_GRANTS[0];
  if (first === undefined) throw new Error('the window has no grants');
  return first;
}

const grant = firstGrant();
const OPEN = new Date('2026-12-23T12:00:00Z');

function windowTicket(overrides: Partial<WindowTicket> = {}): WindowTicket {
  return {
    id: grant.ticket,
    digest: grant.digest,
    status: 'unasked',
    denied: false,
    projectId: 'bullpen',
    title: 'Fix the report layout',
    description: 'The totals row overlaps the table.',
    acceptance: '',
    labels: [],
    createdBy: 'claude-mac',
    createdByAuthenticated: true,
    ...overrides,
  };
}

test('BULLPEN-326: a granted, trusted, unasked ticket starts in the window only when nothing else is open', () => {
  const cases: Array<[string, WindowTicket, Date, boolean]> = [
    ['granted, trusted, unasked, in the window', windowTicket(), OPEN, true],
    ['window closed', windowTicket(), SELF_START_WINDOW_ENDS, false],
    ['recorded denial', windowTicket({ denied: true }), OPEN, false],
    ['open request: may hide a denial Bullpen has not read, so refused', windowTicket({ status: 'waiting' }), OPEN, false],
    ['text changed since the grant', windowTicket({ digest: 'changed' }), OPEN, false],
    ['sensitive label added after the grant', windowTicket({ labels: ['secrets'] }), OPEN, false],
    ['untrusted creator', windowTicket({ createdBy: 'outside-user' }), OPEN, false],
    ['creator not authenticated', windowTicket({ createdByAuthenticated: false }), OPEN, false],
    ['labels unreadable', windowTicket({ labelsUnreadable: true }), OPEN, false],
  ];
  for (const [name, ticket, now, expected] of cases) {
    assert.equal(selfStartWindowAllows(SELF_START_GRANTS, ticket, now), expected, name);
  }
});

test('BULLPEN-326: a claimed window start is refused once the window closes, a denial is recorded, the text changed, or a sensitive label appears', () => {
  const claim = (fields: Partial<WindowTicket>, now: Date, record?: 'denied'): boolean => {
    const db = openDatabase(':memory:');
    if (record !== undefined) appendEvent(db, new Redactor(), { actor: 'test', kind: 'ticket_start', ticket: grant.ticket, payload: { request: 'r1', state: record } });
    const ticket = windowTicket(fields);
    return windowAllowsClaim(db, { id: ticket.id, digest: ticket.digest, projectId: ticket.projectId, title: ticket.title, description: ticket.description, acceptance: ticket.acceptance, labels: ticket.labels, createdBy: ticket.createdBy, createdByAuthenticated: ticket.createdByAuthenticated }, now);
  };
  const cases: Array<[string, boolean, boolean]> = [
    ['in the window, granted text, no denial, no sensitive label', claim({}, OPEN), true],
    ['window closed at claim', claim({}, SELF_START_WINDOW_ENDS), false],
    ['text changed since the grant', claim({ digest: 'changed' }, OPEN), false],
    ['sensitive label added after the grant', claim({ labels: ['secrets'] }, OPEN), false],
    ['denial recorded', claim({}, OPEN, 'denied'), false],
  ];
  for (const [name, expected, actual] of cases) assert.equal(actual, expected, name);
});
