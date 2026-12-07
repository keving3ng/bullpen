import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseModel } from './model.js';

test('BULLPEN-71: the model follows the ticket model, else complexity 1-3 on Sonnet, else Opus; protected projects stay on Opus', () => {
  const cases: [string, { complexity?: number; implementationModel?: string }, boolean, string][] = [
    ['complexity 1', { complexity: 1 }, false, 'sonnet:complexity'],
    ['complexity 3', { complexity: 3 }, false, 'sonnet:complexity'],
    ['complexity 4', { complexity: 4 }, false, 'opus:complexity'],
    ['complexity 0', { complexity: 0 }, false, 'opus:complexity'],
    ['no complexity', {}, false, 'opus:default'],
    ['ticket model wins over complexity', { complexity: 5, implementationModel: 'sonnet' }, false, 'sonnet:ticket_model'],
    ['full model id', { implementationModel: 'claude-haiku-5-5' }, false, 'claude-haiku-5-5:ticket_model'],
    ['free text is not a model', { complexity: 2, implementationModel: 'haiku implements, opus reviews' }, false, 'sonnet:complexity'],
    ['flag-like value is not a model', { implementationModel: '--dangerously-skip' }, false, 'opus:default'],
    ['protected project, low complexity', { complexity: 1 }, true, 'opus:protected_project'],
    ['protected project, ticket asks for sonnet', { implementationModel: 'sonnet' }, true, 'opus:protected_project'],
  ];
  for (const [name, ticket, protectedProject, expected] of cases) {
    const choice = chooseModel(ticket, protectedProject);
    assert.equal(`${choice.model}:${choice.reason}`, expected, name);
  }
});
