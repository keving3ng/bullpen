import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WorkbenchError } from './clients/workbench.js';
import { HOLD_COMMAND_REASON, HOLD_SYNTAX_REPLY, workbenchTicketLookup } from './hold-command.js';
import type { HoldCommandDeps, TicketLookup } from './hold-command.js';
import { handleOwnerCommand } from './owner-commands.js';
import { openDatabase } from './store/db.js';
import { listEvents } from './store/events.js';
import { listActiveHolds } from './store/holds.js';
import { Redactor } from './store/redact.js';

/** 2026-12-03 14:00 in Toronto. */
const NOW = new Date('2026-12-03T19:00:00Z');
const VIVI_IDS = ['VIVI-73', 'VIVI-74'];

function depsWith(lookup: (id: string) => Promise<TicketLookup>): HoldCommandDeps {
  return { tz: 'America/Toronto', now: () => NOW, lookupTicket: lookup };
}

const DEPS = depsWith(async (id) => (VIVI_IDS.includes(id) ? 'exists' : 'missing'));

function setup(): { db: ReturnType<typeof openDatabase>; redactor: Redactor; send(text: string): Promise<string | undefined> } {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  return { db, redactor, send: async (text) => handleOwnerCommand(db, redactor, text, undefined, DEPS) };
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

test('/hold of a ticket Workbench does not have holds nothing', async () => {
  const s = setup();
  assert.equal(await s.send('/hold VIVI-99'), 'No such ticket VIVI-99. Nothing was held.');
  assert.deepEqual(listActiveHolds(s.db, NOW), []);
  assert.deepEqual(listEvents(s.db, 0, 10), []);
});

test('/hold when Workbench cannot answer holds anyway and says it was not verified', async () => {
  const db = openDatabase(':memory:');
  const reply = await handleOwnerCommand(db, new Redactor(), '/hold VIVI-99', undefined, depsWith(async () => 'unknown'));
  assert.equal(reply, 'VIVI-99 is on hold until released: nothing will dispatch it. Reply /release VIVI-99 to lift it. Couldn\'t verify VIVI-99 exists (Workbench did not answer).');
  assert.equal(listActiveHolds(db, NOW).length, 1);
});

test('workbenchTicketLookup: found is exists, 404 is missing, any other failure unknown', async () => {
  const lookup = (error: Error | undefined): Promise<TicketLookup> => workbenchTicketLookup({
    getTicket: async (id) => {
      if (error !== undefined) throw error;
      return { id, projectId: 'vivi', title: 't', description: '', acceptance: '', status: 'ready', version: 1, labels: [], priority: 2, createdBy: 'human' };
    },
  })('VIVI-73');
  assert.equal(await lookup(undefined), 'exists');
  assert.equal(await lookup(new WorkbenchError('not found', 404)), 'missing');
  assert.equal(await lookup(new WorkbenchError('server error', 500)), 'unknown');
  assert.equal(await lookup(new Error('fetch failed')), 'unknown');
});
