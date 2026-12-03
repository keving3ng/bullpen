import { test } from 'node:test';
import assert from 'node:assert/strict';
import { heldReason, holdUntilText, holdReasonSinceLastDispatch, liftHold, placeHold, refuseHeldTicket, resolveHoldUntil } from './holds.js';
import { ScheduleError } from './scheduler/schedule.js';
import { openDatabase } from './store/db.js';
import { appendEvent, listEvents } from './store/events.js';
import { activeHold, listActiveHolds } from './store/holds.js';
import { Redactor } from './store/redact.js';

const TZ = 'America/Toronto';
/** 2026-12-03 14:00 in Toronto (EST, UTC-5). */
const AFTERNOON = new Date('2026-12-03T19:00:00Z');

function setup(): { db: ReturnType<typeof openDatabase>; redactor: Redactor } {
  return { db: openDatabase(':memory:'), redactor: new Redactor() };
}

test('until HH:MM is today when still ahead, else tomorrow, in BULLPEN_TZ', () => {
  assert.equal(resolveHoldUntil('23:00', AFTERNOON, TZ).toISOString(), '2026-12-04T04:00:00.000Z');
  assert.equal(resolveHoldUntil('07:00', AFTERNOON, TZ).toISOString(), '2026-12-04T12:00:00.000Z');
  assert.equal(resolveHoldUntil('14:00', AFTERNOON, TZ).toISOString(), '2026-12-04T19:00:00.000Z');
  assert.throws(() => resolveHoldUntil('25:00', AFTERNOON, TZ), ScheduleError);
});

test('a hold refuses with "held by <setter>: <reason>" until released, and logs both events', () => {
  const { db, redactor } = setup();
  placeHold(db, redactor, { ticket: 'VIVI-73', reason: 'wait for the kickoff', actor: 'leon', until: undefined, now: AFTERNOON });
  assert.equal(refuseHeldTicket(db, 'VIVI-73', AFTERNOON), 'held by Leon: wait for the kickoff');
  assert.equal(refuseHeldTicket(db, 'VIVI-74', AFTERNOON), undefined);
  const released = liftHold(db, redactor, 'VIVI-73', 'kevin', AFTERNOON);
  assert.equal(released?.reason, 'wait for the kickoff');
  assert.equal(refuseHeldTicket(db, 'VIVI-73', AFTERNOON), undefined);
  assert.equal(liftHold(db, redactor, 'VIVI-73', 'kevin', AFTERNOON), undefined);
  const events = listEvents(db, 0, 10).map((event) => [event.kind, event.actor, event.ticket, event.payload]);
  assert.deepEqual(events, [
    ['hold', 'leon', 'VIVI-73', { ticket: 'VIVI-73', reason: 'wait for the kickoff', until: null }],
    ['hold_released', 'kevin', 'VIVI-73', { ticket: 'VIVI-73', reason: 'wait for the kickoff', until: null }],
  ]);
  assert.equal(holdReasonSinceLastDispatch(db, 'VIVI-73'), 'wait for the kickoff');
  assert.equal(holdReasonSinceLastDispatch(db, 'VIVI-74'), undefined);
  // A later dispatch makes the old hold old news.
  appendEvent(db, redactor, { actor: 'supervisor', kind: 'dispatch', ticket: 'VIVI-73', payload: {} });
  assert.equal(holdReasonSinceLastDispatch(db, 'VIVI-73'), undefined);
});

test('a hold expires exactly at its until and is then ignored', () => {
  const { db, redactor } = setup();
  const until = resolveHoldUntil('23:00', AFTERNOON, TZ);
  const hold = placeHold(db, redactor, { ticket: 'VIVI-73', reason: 'r', actor: 'kevin', until, now: AFTERNOON });
  assert.equal(holdUntilText(hold, TZ), 'until Thu 23:00');
  assert.ok(activeHold(db, 'VIVI-73', new Date(until.getTime() - 1)));
  assert.equal(activeHold(db, 'VIVI-73', until), undefined);
  assert.equal(refuseHeldTicket(db, 'VIVI-73', until), undefined);
  assert.deepEqual(listActiveHolds(db, until), []);
  // Releasing an expired hold changes nothing visible and logs nothing.
  assert.equal(liftHold(db, redactor, 'VIVI-73', 'kevin', until), undefined);
  assert.equal(listEvents(db, 0, 10).filter((event) => event.kind === 'hold_released').length, 0);
});

test('holding a held ticket again replaces its reason and until', () => {
  const { db, redactor } = setup();
  placeHold(db, redactor, { ticket: 'VIVI-73', reason: 'first', actor: 'kevin', until: resolveHoldUntil('23:00', AFTERNOON, TZ), now: AFTERNOON });
  placeHold(db, redactor, { ticket: 'VIVI-73', reason: 'second', actor: 'leon', until: undefined, now: AFTERNOON });
  const holds = listActiveHolds(db, AFTERNOON);
  assert.equal(holds.length, 1);
  assert.equal(holds[0]?.reason, 'second');
  assert.equal(holds[0]?.setBy, 'leon');
  assert.equal(holds[0]?.untilIso, undefined);
  assert.equal(heldReason(holds[0] ?? assert.fail('no hold')), 'held by Leon: second');
});

test('a hold names Kevin when he set it, and its reason is stored redacted', () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  redactor.register('super-secret-value');
  placeHold(db, redactor, { ticket: 'VIVI-73', reason: 'token super-secret-value leaked', actor: 'kevin', until: undefined, now: AFTERNOON });
  const refusal = refuseHeldTicket(db, 'VIVI-73', AFTERNOON) ?? '';
  assert.match(refusal, /^held by Kevin: token /);
  assert.doesNotMatch(refusal, /super-secret-value/);
  const stored = db.prepare('SELECT reason FROM ticket_holds').get();
  assert.doesNotMatch(String(stored?.['reason']), /super-secret-value/);
});
