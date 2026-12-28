import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkbenchError } from './clients/workbench.js';
import { createKevinDecisionRecorder } from './kevin-decision-record.js';
import { openDatabase } from './store/db.js';
import { listEvents } from './store/events.js';
import { Redactor } from './store/redact.js';

test('BULLPEN-652: a decision Workbench did not take is never reported as recorded', async () => {
  const refusing = { recordDecision: async () => { throw new WorkbenchError('forbidden', 403); } };
  for (const [name, asks] of [['refused', refusing], ['no token', undefined]] as const) {
    const db = openDatabase(':memory:');
    const told: string[] = [];
    const record = createKevinDecisionRecorder({ db, redactor: new Redactor(), asks, ownerTelegramId: 42, tellKevin: async (text) => { told.push(text); } });
    const said = await record('BULLPEN-1', 'Ship?', 'yes', false);
    assert.match(said ?? '', /not recorded in Workbench/, name);
    assert.deepEqual(told, [said], name);
    assert.equal(listEvents(db, 0, 10)[0]?.payload['stage'], 'ticket_decision_record', name);
  }
});
