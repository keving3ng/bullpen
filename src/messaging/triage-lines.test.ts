import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BlockedQuestion } from '../triage/events.js';
import { MAX_QUESTION_LINE_LENGTH, tessAsksLine } from './triage-lines.js';

function question(text: string): BlockedQuestion {
  return { eventId: 7, ticket: 'POUR-9', question: text, options: ['Postgres', 'SQLite'], provenance: false, version: 3 };
}

test('a Tess question names its ticket', () => {
  assert.equal(tessAsksLine(question('Postgres or SQLite?')), 'Tess asks (POUR-9): Postgres or SQLite?');
});

test('a question is flattened to one line, double quotes turned single, and capped', () => {
  const text = tessAsksLine(question(`Use "A"\nor ${'b'.repeat(400)}?`)).slice('Tess asks (POUR-9): '.length);
  assert.equal(text.includes('\n'), false);
  assert.ok(text.startsWith("Use 'A' or b"));
  assert.equal(text.length, MAX_QUESTION_LINE_LENGTH);
  assert.ok(text.endsWith('…'));
});
