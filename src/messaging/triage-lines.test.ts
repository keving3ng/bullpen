import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BlockedQuestion } from '../triage/events.js';
import { MAX_QUESTION_LINE_LENGTH, triageBriefLines } from './triage-lines.js';

function question(text: string): BlockedQuestion {
  return { eventId: 7, ticket: 'POUR-9', question: text, options: ['Postgres', 'SQLite'], provenance: false, version: 3 };
}

test('no triage lines when triage did nothing and nothing is stuck', () => {
  assert.deepEqual(triageBriefLines({ ready: 0, duplicate: 0, blocked: 0 }, [], 0), []);
});

test('totals, then each blocked question as "Tess asks"', () => {
  assert.deepEqual(triageBriefLines({ ready: 12, duplicate: 3, blocked: 1 }, [question('Postgres or SQLite?')], 0), [
    'Triage: 12 to Ready · 3 cancelled as duplicate · 1 blocked with a question',
    '- Tess asks (POUR-9): Postgres or SQLite?',
  ]);
});

test('stuck tickets are counted in the totals, even on a quiet day', () => {
  assert.deepEqual(triageBriefLines({ ready: 0, duplicate: 0, blocked: 0 }, [], 2), ['Triage: 0 to Ready · 0 cancelled as duplicate · 0 blocked with a question · 2 stuck']);
});

test('a question is flattened to one line, double quotes turned single, and capped', () => {
  const lines = triageBriefLines({ ready: 0, duplicate: 0, blocked: 1 }, [question(`Use "A"\nor ${'b'.repeat(400)}?`)], 0);
  const text = lines[1]?.slice('- Tess asks (POUR-9): '.length) ?? '';
  assert.equal(text.includes('\n'), false);
  assert.ok(text.startsWith("Use 'A' or b"));
  assert.equal(text.length, MAX_QUESTION_LINE_LENGTH);
  assert.ok(text.endsWith('…'));
});
