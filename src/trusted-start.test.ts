import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isTrustedCreatorStart } from './trusted-start.js';
import { LEON_SYSTEM_PROMPT, leonSystemPrompt, TRUSTED_STARTS_SECTION } from './leon/persona.js';

test('BULLPEN-126: with trusted starts off Leon gets the base prompt exactly; on, the base plus the section', () => {
  assert.equal(leonSystemPrompt({ actThenTell: false, trustedStarts: false }), LEON_SYSTEM_PROMPT);
  assert.equal(leonSystemPrompt({ actThenTell: false, trustedStarts: true }), LEON_SYSTEM_PROMPT + TRUSTED_STARTS_SECTION);
});

test('BULLPEN-126: only an authenticated Kevin or claude-mac ticket with no human-held label is a trusted start (Keg\'s rule)', () => {
  const base = { projectId: 'bullpen', createdBy: 'human', createdByAuthenticated: true, labels: ['keg'] };
  const cases: Array<[string, Partial<typeof base> & { heldForHuman?: string[] }, boolean]> = [
    ['human', {}, true],
    ['BENCH-418: Workbench holds nothing', { heldForHuman: [] }, true],
    ['BENCH-418: needs-kevin', { labels: ['needs-kevin'], heldForHuman: ['needs-kevin'] }, false],
    ['BENCH-418: human-signoff', { labels: ['human-signoff'], heldForHuman: ['human-signoff'] }, false],
    ['BENCH-418: Security Review', { labels: ['Security Review'], heldForHuman: ['security-review'] }, false],
    ['BENCH-418: Human_Only', { labels: ['Human_Only'], heldForHuman: ['human-only'] }, false],
    ['claude-mac', { createdBy: 'claude-mac' }, true],
    ['codex outside Workbench', { createdBy: 'codex-mac' }, false],
    ['leon', { createdBy: 'bullpen-leon' }, false],
    ['triage', { createdBy: 'bullpen-triage' }, false],
    ['unauthenticated', { createdByAuthenticated: false }, false],
    ['security label', { labels: ['security'] }, false],
    ['hold label', { labels: ['on-hold'] }, false],
  ];
  for (const [name, overrides, expected] of cases) assert.equal(isTrustedCreatorStart({ ...base, ...overrides }), expected, name);
});
