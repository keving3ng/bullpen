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
    const choice = chooseModel({ labels: [], title: '', description: '', acceptance: '', ...ticket }, protectedProject);
    assert.equal(`${choice.model}:${choice.reason}`, expected, name);
  }
});

test('BULLPEN-307: visual work runs on Opus whatever the ticket asks; pure code keeps the asked model', () => {
  const base = { labels: [] as string[], title: 'Fix parser', description: 'Change the lexer.', acceptance: 'Tests pass.' };
  const cases: [string, Partial<typeof base> & { implementationModel?: string }, string][] = [
    ['visual label forces Opus over haiku', { labels: ['visual'], implementationModel: 'haiku' }, `${OPUS}:visual_work`],
    ['visual label is case-insensitive', { labels: ['Visual'] }, `${OPUS}:visual_work`],
    ['visual wording in title', { title: 'Tighten the layout of the settings page', implementationModel: 'haiku' }, `${OPUS}:visual_work`],
    ['styling wording in acceptance', { acceptance: 'Button styling matches the mock.', implementationModel: 'haiku' }, `${OPUS}:visual_work`],
    ['style word in title', { title: 'Change the style of the header', implementationModel: 'haiku' }, `${OPUS}:visual_work`],
    ['colour word in description', { description: 'Fix colour of the chart.', implementationModel: 'haiku' }, `${OPUS}:visual_work`],
    ['vue component file', { description: 'Edit App.vue.', implementationModel: 'haiku' }, `${OPUS}:visual_work`],
    ['docker image is not visual', { title: 'Bump the Docker base image to node 22', implementationModel: 'haiku' }, 'haiku:ticket_model'],
    ['render in a template engine is not visual', { title: 'Render the prompt template with the new fields', implementationModel: 'haiku' }, 'haiku:ticket_model'],
    ['component file type in description', { description: 'Edit src/Card.tsx to add a border.', implementationModel: 'haiku' }, `${OPUS}:visual_work`],
    ['stylesheet file type in description', { description: 'Update app.css.', implementationModel: 'haiku' }, `${OPUS}:visual_work`],
    ['code ticket asks haiku and keeps it', { implementationModel: 'haiku' }, 'haiku:ticket_model'],
    ['pure code ticket defaults to Opus', {}, `${OPUS}:default`],
  ];
  for (const [name, overrides, expected] of cases) {
    const ticket = { ...base, ...overrides };
    const choice = chooseModel(ticket, false);
    assert.equal(`${choice.model}:${choice.reason}`, expected, name);
  }
});

test('BULLPEN-307: a protected project stays on Opus for visual work too', () => {
  const choice = chooseModel({ labels: ['visual'], title: 'x', description: '', acceptance: '', implementationModel: 'haiku' }, true);
  assert.equal(`${choice.model}:${choice.reason}`, `${OPUS}:protected_project`);
});

