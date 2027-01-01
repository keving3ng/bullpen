import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../store/db.js';
import { idleSlotRow } from './idle-slots.js';

const HOLD_MS = 90 * 60_000;

test('BULLPEN-498: idle slot-hours are min(free, waiting), stop at downtime and cross midnight', () => {
  const db = openDatabase(':memory:');
  const beat = db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'heartbeat', 'heartbeat', ?)");
  const run = db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at) VALUES (?, 'p', 't', 0, 's', ?, ?)");
  const payload = (waiting: Record<string, number>): string => JSON.stringify({ runCeiling: 3, waiting });
  beat.run('2026-03-01T23:30:00.000Z', payload({ usage_paused: 2 }));
  beat.run('2026-03-02T10:00:00.000Z', payload({ not_started: 5 }));
  run.run('a', '2026-03-01T22:00:00.000Z', null);
  run.run('b', '2026-03-02T10:30:00.000Z', '2026-03-02T11:00:00.000Z');
  const row = idleSlotRow(db, '2026-03-02', new Date('2026-03-03T12:00:00Z'), HOLD_MS);
  assert.deepEqual(row.detail, { measured_hours: 2.5, hours_by_reason: { usage_paused: 2, not_started: 2.5 } });
  assert.equal(row.value, null, 'a day measured for under 20 hours has no value');
});

test('BULLPEN-858: a fully measured day with 3 slots and 1 waiting ticket counts one idle slot, not three', () => {
  const db = openDatabase(':memory:');
  const beat = db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'heartbeat', 'heartbeat', ?)");
  for (let hour = 0; hour < 24; hour += 1) {
    beat.run(new Date(Date.UTC(2026, 2, 2, hour)).toISOString(), JSON.stringify({ runCeiling: 3, waiting: { not_started: 1 } }));
  }
  const row = idleSlotRow(db, '2026-03-02', new Date('2026-03-03T12:00:00Z'), HOLD_MS);
  assert.equal(row.value, 24);
  assert.deepEqual(row.detail, { measured_hours: 24, hours_by_reason: { not_started: 24 } });
});
