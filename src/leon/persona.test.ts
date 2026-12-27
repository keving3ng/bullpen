import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deadlockPromptNote } from '../coordinator/reviewer-deadlock.js';
import { openDatabase } from '../store/db.js';
import { ACT_THEN_TELL_SECTION, ASK_FIRST_CASES, LEON_SYSTEM_PROMPT, leonSystemPrompt } from './persona.js';

test('BULLPEN-127: with act-then-tell on every ask-first case and the Kevin-only choices are still stated', () => {
  const prompt = leonSystemPrompt({ actThenTell: true, trustedStarts: false });
  assert.ok(prompt.startsWith(LEON_SYSTEM_PROMPT));
  assert.ok(prompt.endsWith(ACT_THEN_TELL_SECTION));
  for (const name of ASK_FIRST_CASES) assert.ok(prompt.includes(name), name);
  for (const phrase of ['irreversible or destructive', 'the security core', 'money, or anything public', "a new project's home", 'product or design taste call', 'conflict between two of his own instructions']) {
    assert.ok(ACT_THEN_TELL_SECTION.includes(phrase), phrase);
  }
});

test('BULLPEN-204: Leon states an item no agent can reach in one line and never asks about it', () => {
  assert.match(LEON_SYSTEM_PROMPT, /acceptance item no agent can reach[^\n]*never a question[^\n]*one plain line/);
});

test('BULLPEN-127: the coordinator is told to split after 2 reviewer blocks on one ticket, and not before or for the security core', () => {
  const db = openDatabase(':memory:');
  const block = (ticket: string, reason: string): void => {
    db.prepare("INSERT INTO events (ts, actor, kind, ticket, payload) VALUES ('t', 'bullpen', 'blocked', ?, ?)").run(ticket, JSON.stringify({ reason }));
  };
  block('A-1', 'the reviewer blocked the change: loop has no limit');
  assert.equal(deadlockPromptNote(db, 'A-1'), '');
  block('A-1', 'the reviewer blocked the change: loop has no limit');
  assert.match(deadlockPromptNote(db, 'A-1'), /Split the change/);
  block('B-1', 'the reviewer blocked the change: it weakens the approval check');
  block('B-1', 'the reviewer blocked the change: it weakens the approval check');
  assert.equal(deadlockPromptNote(db, 'B-1'), '');
});
