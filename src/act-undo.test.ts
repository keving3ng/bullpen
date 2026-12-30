import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACT_STAGE, handleUndoTap, undoButton } from './act-undo.js';
import { currentHoldId, liftHold, placeHold } from './holds.js';
import { openDatabase } from './store/db.js';
import { appendEvent } from './store/events.js';
import { activeHold } from './store/holds.js';
import { Redactor } from './store/redact.js';

test('BULLPEN-800: an old Undo button does not lift a newer hold', () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const now = new Date();
  const hold = (reason: string): void => void placeHold(db, redactor, { ticket: 'POUR-1', reason, actor: 'leon', until: undefined, now });
  hold('first');
  appendEvent(db, redactor, { actor: 'leon', kind: 'warn', payload: { stage: ACT_STAGE, action: 'hold', target: 'POUR-1', holdId: currentHoldId(db, 'POUR-1'), reason: 'first', line: 'held' } });
  const act = db.prepare("SELECT MAX(id) AS id FROM events WHERE kind = 'warn' AND actor = 'leon' AND json_extract(payload, '$.stage') = ?").get(ACT_STAGE);
  liftHold(db, redactor, 'POUR-1', 'leon', now);
  assert.equal(activeHold(db, 'POUR-1', now), undefined);
  hold('Kevin asked');
  const reply = handleUndoTap(db, redactor, undoButton(Number(act?.['id'])).data, now);
  assert.equal(activeHold(db, 'POUR-1', now)?.reason, 'Kevin asked', `the old Undo lifted the newer hold: ${String(reply)}`);
});
