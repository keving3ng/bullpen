import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HOLD_COMMAND_REASON, HOLD_SYNTAX_REPLY } from './hold-command.js';
import { handleOwnerCommand } from './owner-commands.js';
import { openDatabase } from './store/db.js';
import { listEvents } from './store/events.js';
import { listActiveHolds } from './store/holds.js';
import { Redactor } from './store/redact.js';

/** 2026-12-03 14:00 in Toronto. */
const NOW = new Date('2026-12-03T19:00:00Z');
const CLOCK = { tz: 'America/Toronto', now: (): Date => NOW };

function setup(): { db: ReturnType<typeof openDatabase>; redactor: Redactor; send(text: string): Promise<string | undefined> } {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  return { db, redactor, send: async (text) => handleOwnerCommand(db, redactor, text, undefined, CLOCK) };
}

test('/hold <TICKET> holds until released and logs a kevin hold event', async () => {
  const s = setup();
  assert.equal(await s.send('/hold VIVI-73'), 'VIVI-73 is on hold until released: nothing will dispatch it. Reply /release VIVI-73 to lift it.');
  const [hold] = listActiveHolds(s.db, NOW);
  assert.equal(hold?.reason, HOLD_COMMAND_REASON);
  assert.equal(hold?.setBy, 'kevin');
  assert.equal(hold?.untilIso, undefined);
  const events = listEvents(s.db, 0, 10);
  assert.deepEqual(events.map((event) => [event.kind, event.actor, event.ticket]), [['hold', 'kevin', 'VIVI-73']]);
});

test('/hold <TICKET> until HH:MM holds until the next local HH:MM', async () => {
  const s = setup();
  assert.equal(await s.send('/hold VIVI-73 until 07:00'), 'VIVI-73 is on hold until Fri 07:00: nothing will dispatch it. Reply /release VIVI-73 to lift it.');
  assert.equal(listActiveHolds(s.db, NOW)[0]?.untilIso, '2026-12-04T12:00:00.000Z');
});

test('/release <TICKET> lifts a hold, and says so when there is none', async () => {
  const s = setup();
  await s.send('/hold VIVI-73');
  assert.equal(await s.send('/release VIVI-73'), 'VIVI-73 is released: it can be dispatched again.');
  assert.deepEqual(listActiveHolds(s.db, NOW), []);
  assert.equal(await s.send('/release VIVI-73'), 'VIVI-73 has no active hold. Nothing changed.');
  assert.deepEqual(listEvents(s.db, 0, 10).map((event) => [event.kind, event.actor]), [['hold', 'kevin'], ['hold_released', 'kevin']]);
});

test('near misses get the hold syntax and change nothing', async () => {
  const s = setup();
  for (const text of ['/hold', '/hold vivi-73', '/hold VIVI-73 until 7am', '/hold VIVI-73 until 25:00', '/hold VIVI-73 until 7:00', '/hold  VIVI-73', '/hold VIVI-73 please', '/release', '/release VIVI-73 now', '/Hold VIVI-73', ' /release VIVI-73']) {
    assert.equal(await s.send(text), HOLD_SYNTAX_REPLY, text);
  }
  assert.deepEqual(listActiveHolds(s.db, NOW), []);
  assert.deepEqual(listEvents(s.db, 0, 10), []);
});
