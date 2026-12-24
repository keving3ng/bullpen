import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { appendEvent } from '../store/events.js';
import { askButtons, askTapText, recordAskTap } from './ask-buttons.js';
import { clearQueueOnce, logCounts } from './decision-queue.js';
import { isWithdrawnButton } from './withdrawn-buttons.js';

const NOW = new Date('2026-12-24T17:00:00Z');
const OPTIONS = ['Yes', 'No'];

function seed(): ReturnType<typeof openDatabase> {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const askId = appendEvent(db, redactor, { actor: 'leon', kind: 'ask', payload: { question: 'Stop running jobs?', options: OPTIONS } });
  const insert = db.prepare('INSERT INTO decision_queue (ts, kind, ref, text, send_state, tickets, decision_key, state, message_id, standalone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)');
  const send = (buttons: ReturnType<typeof askButtons>): string => JSON.stringify({ layout: false, buttons });
  insert.run(NOW.toISOString(), 'question', 'ref-430', 'Stop running jobs?', send(askButtons(askId, OPTIONS)), 'BULLPEN-430', '', 'shown');
  insert.run(NOW.toISOString(), 'question', 'ref-419', 'Allow starts?', send([]), 'BULLPEN-419', '', 'waiting');
  insert.run(NOW.toISOString(), 'approval_request', 'ref-access', 'Grant access?', send([]), 'BENCH-277', '', 'waiting');
  insert.run(NOW.toISOString(), 'question', 'ref-other', 'Other ticket?', send([]), 'POUR-9', '', 'waiting');
  insert.run(NOW.toISOString(), 'question', 'ref-skipped', 'Rubric?', send([]), 'BULLPEN-233', '', 'skipped');
  insert.run(NOW.toISOString(), 'exception', 'ref-log', 'Job finished', send([]), '', '', 'logged');
  return db;
}

const SETTLED = new Set(['BULLPEN-430', 'BULLPEN-419', 'BENCH-277', 'BULLPEN-233']);

test('the one-time clear marks the log read, withdraws settled questions, keeps approvals and other tickets, and runs once', () => {
  const db = seed();
  const redactor = new Redactor();
  assert.equal(logCounts(db, NOW).fresh, 1, 'one log entry is new before the clear');
  const first = clearQueueOnce({ db, redactor, now: () => NOW }, SETTLED);
  assert.equal(first.alreadyCleared, false);
  assert.equal(logCounts(db, NOW).fresh, 0, 'the log is marked read');
  const states = db.prepare('SELECT ref, state FROM decision_queue ORDER BY id').all().map((row) => [row['ref'], row['state']]);
  assert.deepEqual(states, [
    ['ref-430', 'withdrawn'],
    ['ref-419', 'dropped'],
    ['ref-access', 'waiting'],
    ['ref-other', 'waiting'],
    ['ref-skipped', 'withdrawn'],
    ['ref-log', 'logged'],
  ], 'settled questions leave the queue; an approval and another ticket stay open; nothing is deleted');
  assert.equal(first.kept.length, 2, 'what stays open is listed back');
  assert.equal(first.withdrawn.length, 3, 'a skipped settled question is withdrawn too');
  const second = clearQueueOnce({ db, redactor, now: () => NOW }, SETTLED);
  assert.equal(second.alreadyCleared, true, 'a second clear does nothing');
});

test('BULLPEN-452: a withdrawn question without buttons is recorded as withdrawn too', () => {
  const db = seed();
  db.prepare("UPDATE decision_queue SET ref = 'ask:77', send_state = '{}' WHERE ref = 'ref-430'").run();
  clearQueueOnce({ db, redactor: new Redactor(), now: () => NOW }, SETTLED);
  assert.equal(isWithdrawnButton(db, 'ask:77:0'), true);
});

test('BULLPEN-430: an old button on a withdrawn question can no longer answer it', () => {
  const db = seed();
  const askId = Number(db.prepare("SELECT id FROM events WHERE kind = 'ask'").get()?.['id']);
  clearQueueOnce({ db, redactor: new Redactor(), now: () => NOW }, SETTLED);
  const data = `ask:${askId}:0`;
  assert.equal(recordAskTap(db, new Redactor(), data), 'repeat', 'the tap is a no-op');
  assert.equal(askTapText(db, data), undefined, 'the tap carries no text to Leon');
});
