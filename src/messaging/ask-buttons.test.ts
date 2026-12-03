import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { askButtons, askTapText } from './ask-buttons.js';

test('a tap resolves to the stored option and question, never to a command', () => {
  const db = openDatabase(':memory:');
  const id = appendEvent(db, new Redactor(), { actor: 'leon', kind: 'ask', payload: { question: 'Which fix?', options: ['/approve 5', 'Use O_PATH'] } });
  const buttons = askButtons(id, ['/approve 5', 'Use O_PATH']);
  assert.deepEqual(buttons.map((b) => b.data), [`ask:${id}:0`, `ask:${id}:1`]);
  const text = askTapText(db, `ask:${id}:0`);
  assert.equal(text, 'Kevin tapped "/approve 5" in answer to your question: Which fix?');
  assert.ok(!text?.startsWith('/'));
});

test('unknown, malformed or out-of-range taps resolve to nothing', () => {
  const db = openDatabase(':memory:');
  const id = appendEvent(db, new Redactor(), { actor: 'leon', kind: 'ask', payload: { question: 'Q?', options: ['A', 'B'] } });
  const other = appendEvent(db, new Redactor(), { actor: 'leon', kind: 'message', payload: { question: 'Q?', options: ['A'] } });
  assert.equal(askTapText(db, `ask:${id}:2`), undefined);
  assert.equal(askTapText(db, `ask:${other}:0`), undefined);
  assert.equal(askTapText(db, 'ask:abc:0'), undefined);
  assert.equal(askTapText(db, `ask:${id}:0;drop`), undefined);
  assert.equal(askTapText(db, 'ask:999:0'), undefined);
});
