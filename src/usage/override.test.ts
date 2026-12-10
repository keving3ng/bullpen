import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TurnOrigin } from '../leon/turn-context.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { appendEvent } from '../store/events.js';
import { mayOverrideUsage, mayOverrideUsageFor } from './override.js';
import { grantOverrideOnTap, OVERRIDE_OFFER_TTL_MINUTES } from './override-offers.js';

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

const NOW = new Date();
const MINUTE_MS = 60_000;
/** Kevin's message arrived after the offers these tests create. */
const TURN = new Date(NOW.getTime() + MINUTE_MS);

function offered(tickets: string[]): { db: ReturnType<typeof openDatabase>; redactor: Redactor; askId: number } {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const askId = appendEvent(db, redactor, { actor: 'leon', kind: 'ask', payload: { question: 'start them?', options: ['Start despite limit', 'Not now'], overrideTickets: tickets } });
  return { db, redactor, askId };
}

test('BULLPEN-149: "start those despite the limit" counts as naming only the newest offer\'s ids, and only when typed by Kevin', () => {
  const { db } = offered(['POUR-1', 'POUR-2']);
  const typed = 'start those 2 tickets despite the usage limit';
  const cases: [string, TurnOrigin, string, boolean][] = [
    ['typed, offered id', kevin(typed), 'POUR-2', true],
    ['typed, id not on the list', kevin(typed), 'POUR-9', false],
    ['voice transcript', { kind: 'kevin_telegram', messageId: 1, text: typed, voice: true }, 'POUR-1', false],
    ['negation', kevin("don't start those despite the usage limit"), 'POUR-1', false],
    ['does not say to go past the limit', kevin('start those'), 'POUR-1', false],
    ['no "those"', kevin('start them despite the usage limit'), 'POUR-1', false],
    ['heartbeat turn', { kind: 'heartbeat' }, 'POUR-1', false],
    ['a tap with no grant', kevin(typed, true), 'POUR-1', false],
  ];
  for (const [label, origin, ticket, expected] of cases) assert.equal(mayOverrideUsageFor(db, origin, ticket, NOW, TURN), expected, label);
  assert.equal(mayOverrideUsageFor(db, kevin(typed), 'POUR-1', NOW, new Date(NOW.getTime() - MINUTE_MS)), false, 'BULLPEN-149: an offer Leon made during this turn is not what Kevin replied to');
  assert.equal(mayOverrideUsageFor(db, kevin(typed), 'POUR-1', NOW, undefined), false, 'no open turn');
  const later = new Date(NOW.getTime() + (OVERRIDE_OFFER_TTL_MINUTES + 1) * MINUTE_MS);
  assert.equal(mayOverrideUsageFor(db, kevin(typed), 'POUR-1', later, TURN), false, 'an old offer is not "those"');
});

test('BULLPEN-149: only Kevin\'s tap on the first button grants, only for the offered ids, and it expires', () => {
  const { db, redactor, askId } = offered(['POUR-1']);
  const tap = kevin('Kevin tapped option 1', true);
  assert.equal(mayOverrideUsageFor(db, tap, 'POUR-1', NOW, TURN), false, 'offer sent, nothing tapped');
  assert.equal(grantOverrideOnTap(db, redactor, `ask:${askId}:1`), false, 'Not now grants nothing');
  appendEvent(db, redactor, { actor: 'leon', kind: 'ask', payload: { question: 'plain', options: ['a', 'b'] } });
  assert.equal(grantOverrideOnTap(db, redactor, 'ask:2:0'), false, 'an ordinary ask grants nothing');
  assert.equal(grantOverrideOnTap(db, redactor, `ask:${askId}:0`), true);
  assert.equal(mayOverrideUsageFor(db, tap, 'POUR-1', NOW, TURN), true);
  assert.equal(mayOverrideUsageFor(db, tap, 'POUR-2', NOW, TURN), false, 'not an offered id');
  assert.equal(mayOverrideUsageFor(db, { kind: 'heartbeat' }, 'POUR-1', NOW, TURN), false, 'a grant is for the tapped turn only');
  assert.equal(mayOverrideUsageFor(db, { kind: 'kevin_telegram', messageId: 1, text: 'tap', tapped: true, voice: true }, 'POUR-1', NOW, TURN), false);
  const later = new Date(NOW.getTime() + (OVERRIDE_OFFER_TTL_MINUTES + 1) * MINUTE_MS);
  assert.equal(mayOverrideUsageFor(db, tap, 'POUR-1', later, TURN), false, 'a grant ends on its own');
});
