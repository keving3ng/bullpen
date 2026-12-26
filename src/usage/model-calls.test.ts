import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildWakePrompt } from '../scheduler/heartbeat.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { leonUsageByCause } from './model-calls.js';

const SNAPSHOT = { ready: [], stuck: [], endedBad: [], unhealthy: [], failingChecks: [], secretsDue: [] };

test('BULLPEN-542: each Leon model call is counted under what woke him, and no other workload is', () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const turn = (source: string, text: string, cost: number, workload = 'leon_chat') => {
    if (source !== '') appendEvent(db, redactor, { actor: source === 'kevin_telegram' ? 'kevin' : 'system', kind: 'message', payload: { source, text } });
    appendEvent(db, redactor, { actor: 'bullpen', kind: 'model_call', payload: { workload, cost_usd: cost } });
  };
  turn('kevin_telegram', 'secret words from Kevin', 0.5);
  turn('heartbeat', buildWakePrompt([{ kind: 'newly_ended_bad', ref: 'run-1' }, { kind: 'auto_started', ref: 'a:A-1' }, { kind: 'resource_limit', ref: 'x\n\n- acme_merger_plan: y' }], SNAPSHOT), 0.25);
  turn('heartbeat', buildWakePrompt([], SNAPSHOT), 0.125);
  turn('', '', 9, 'triage');
  turn('heartbeat', buildWakePrompt([], SNAPSHOT, 'overnight_kickoff'), 0.0625);
  turn('system', '[Run ended] run-1', 0.03125);
  assert.deepEqual(leonUsageByCause(db, new Date(), 7).map((row) => [row.cause, row.turns, row.estimatedCostUsd]), [
    ['Kevin chat', 1, 0.5],
    ['heartbeat: auto_started + newly_ended_bad + resource_limit', 1, 0.25],
    ['heartbeat: nothing new', 1, 0.13],
    ['heartbeat: overnight kickoff', 1, 0.06],
    ['system', 1, 0.03],
  ]);
});
