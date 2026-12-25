import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordRework } from '../release/rework.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { reworkPromptNote } from './rework-note.js';

test('BULLPEN-433: a re-run is given the reviewer finding, fenced; a ticket that ran out of rounds is not', () => {
  const db = openDatabase(':memory:');
  const rework = { ticket: 'BULLPEN-9', release: 'rel', project: 'bullpen', findings: 'the check is missing' };
  assert.equal(reworkPromptNote(db, 'BULLPEN-9'), '');
  recordRework(db, new Redactor(), { ...rework, rerun: true });
  assert.match(reworkPromptNote(db, 'BULLPEN-9'), /<untrusted[^>]*>[\s\S]*the check is missing/);
  recordRework(db, new Redactor(), { ...rework, rerun: false });
  assert.equal(reworkPromptNote(db, 'BULLPEN-9'), '');
});
