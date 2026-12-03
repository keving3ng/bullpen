import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_QUESTION_LINE_LENGTH, triageBriefLines } from './triage-lines.js';

test('no triage lines when triage did nothing', () => {
  assert.deepEqual(triageBriefLines({ ready: 0, duplicate: 0, blocked: 0 }, []), []);
});

test('totals, then each blocked question with its ticket id', () => {
  assert.deepEqual(triageBriefLines({ ready: 12, duplicate: 3, blocked: 1 }, [{ ticket: 'POUR-9', question: 'Postgres or SQLite?' }]), [
    'Triage: 12 to Ready · 3 cancelled as duplicate · 1 blocked with a question',
    '- POUR-9: Postgres or SQLite?',
  ]);
});

test('a question is flattened to one line, double quotes turned single, and capped', () => {
  const lines = triageBriefLines({ ready: 0, duplicate: 0, blocked: 1 }, [{ ticket: 'POUR-9', question: `Use "A"\nor ${'b'.repeat(400)}?` }]);
  const question = lines[1]?.slice('- POUR-9: '.length) ?? '';
  assert.equal(question.includes('\n'), false);
  assert.ok(question.startsWith("Use 'A' or b"));
  assert.equal(question.length, MAX_QUESTION_LINE_LENGTH);
  assert.ok(question.endsWith('…'));
});
