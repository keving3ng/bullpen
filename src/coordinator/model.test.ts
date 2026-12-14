import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseModel } from './model.js';

const OPUS = 'claude-opus-5-5';

test('BULLPEN-71, BULLPEN-173: Opus unless the ticket names Opus or Haiku; Sonnet is refused; protected projects stay on Opus', () => {
  const cases: [string, { complexity?: number; implementationModel?: string }, boolean, string][] = [
    // BULLPEN-173: complexity 1-3 used to pick Sonnet.
    ['complexity 1', { complexity: 1 }, false, `${OPUS}:default`],
    ['ticket asks for haiku', { complexity: 5, implementationModel: 'haiku' }, false, 'haiku:ticket_model'],
    ['full haiku id', { implementationModel: 'claude-haiku-5-5' }, false, 'claude-haiku-5-5:ticket_model'],
    ['full opus id', { implementationModel: 'claude-opus-5-5[1m]' }, false, 'claude-opus-5-5[1m]:ticket_model'],
    ['BULLPEN-173: sonnet alias refused', { complexity: 2, implementationModel: 'sonnet' }, false, `${OPUS}:sonnet_refused`],
    ['BULLPEN-173: sonnet id refused', { implementationModel: 'claude-sonnet-5-5' }, false, `${OPUS}:sonnet_refused`],
    ['another family is not used', { implementationModel: 'claude-fable-5-2' }, false, `${OPUS}:default`],
    ['free text is not a model', { implementationModel: 'haiku implements, opus reviews' }, false, `${OPUS}:default`],
    ['flag-like value is not a model', { implementationModel: '--dangerously-skip' }, false, `${OPUS}:default`],
    ['protected project, ticket asks for haiku', { implementationModel: 'haiku' }, true, `${OPUS}:protected_project`],
  ];
  for (const [name, ticket, protectedProject, expected] of cases) {
    const choice = chooseModel(ticket, protectedProject);
    assert.equal(`${choice.model}:${choice.reason}`, expected, name);
  }
});
