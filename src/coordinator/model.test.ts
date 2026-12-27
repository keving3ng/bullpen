import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseModel, isVisualPath, isVisualTicket } from './model.js';
import type { ModelTicket } from './model.js';
import { applyModelSettings } from '../model-roles.js';

const OPUS = 'claude-opus-5-6';
const SONNET = 'claude-sonnet-5-6';
const CODE: ModelTicket = { title: 'Retry the Workbench claim', labels: ['bug'], description: 'Fix src/clients/workbench.ts', acceptance: 'A test covers it' };

test('BULLPEN-71, BULLPEN-307, BULLPEN-450: Sonnet for a well-scoped ticket, the ticket-named model otherwise; protected projects and visual or unclear tickets stay on Opus', () => {
  const cases: [string, Partial<ModelTicket> & { complexity?: number }, boolean, string][] = [
    ['complexity 1', { complexity: 1 }, false, `${SONNET}:well_scoped`],
    ['complexity 3', { complexity: 3 }, false, `${SONNET}:well_scoped`],
    ['complexity 0 is no score', { complexity: 0 }, false, `${OPUS}:default`],
    ['plain backend ticket at 2', { complexity: 2, title: 'Log the retry count', acceptance: 'The log line has the count' }, false, `${SONNET}:well_scoped`],
    ['visual wording: buttons and dark mode', { complexity: 1, title: 'Make the dashboard buttons bigger and fix the dark-mode colours' }, false, `${OPUS}:visual`],
    ['visual wording: chart image', { complexity: 2, title: 'Render the usage chart as an image' }, false, `${OPUS}:visual`],
    ['visual wording: CSS', { complexity: 1, title: 'Fix the CSS of the header' }, false, `${OPUS}:visual`],
    ['visual wording: hyphenated', { complexity: 1, title: 'Tidy the home-page header' }, false, `${OPUS}:visual`],
    ['visual wording: restyle', { complexity: 1, title: 'Restyle the settings popup' }, false, `${OPUS}:visual`],
    ['visual label user-interface', { complexity: 2, labels: ['user-interface'] }, false, `${OPUS}:visual`],
    ['complexity 4', { complexity: 4 }, false, `${OPUS}:default`],
    ['small but says too little', { complexity: 1, description: '', acceptance: '' }, false, `${OPUS}:default`],
    ['small but protected', { complexity: 1 }, true, `${OPUS}:protected_project`],
    ['small but visual', { complexity: 1, labels: ['ui'] }, false, `${OPUS}:visual`],
    ['ticket asks for haiku', { complexity: 5, implementationModel: 'haiku' }, false, 'haiku:ticket_model'],
    ['full haiku id', { implementationModel: 'claude-haiku-5-5' }, false, 'claude-haiku-5-5:ticket_model'],
    ['full opus id', { implementationModel: 'claude-opus-5-6[1m]' }, false, 'claude-opus-5-6[1m]:ticket_model'],
    ['ticket asks for sonnet', { complexity: 8, implementationModel: 'sonnet' }, false, 'sonnet:ticket_model'],
    ['ticket asks for a sonnet id', { implementationModel: 'claude-sonnet-5-5' }, false, 'claude-sonnet-5-5:ticket_model'],
    ['an id Bullpen does not ship is not used', { implementationModel: 'claude-opus-9' }, false, `${OPUS}:default`],
    ['an old id is not used', { implementationModel: 'claude-haiku-4-5' }, false, `${OPUS}:default`],
    ['another family is not used', { implementationModel: 'claude-fable-5-2' }, false, `${OPUS}:default`],
    ['free text is not a model', { implementationModel: 'haiku implements, opus reviews' }, false, `${OPUS}:default`],
    ['flag-like value is not a model', { implementationModel: '--dangerously-skip' }, false, `${OPUS}:default`],
    ['protected project, ticket asks for haiku', { implementationModel: 'haiku' }, true, `${OPUS}:protected_project`],
    ['BULLPEN-307: visual label, haiku asked', { implementationModel: 'haiku', labels: ['visual'], complexity: 1 }, false, `${OPUS}:visual`],
    ['BULLPEN-307: stylesheet named, haiku asked', { implementationModel: 'claude-haiku-5-5', description: 'Tighten web/app.css spacing' }, false, `${OPUS}:visual`],
    ['BULLPEN-639: haiku[1m] on a visual ticket', { implementationModel: 'haiku[1m]', labels: ['ui'] }, false, `${OPUS}:visual`],
    ['BULLPEN-639: opus[1m] on a visual ticket', { implementationModel: 'opus[1m]', labels: ['ui'] }, false, `${OPUS}:visual`],
    ['BULLPEN-639: sonnet[1m] on a visual ticket', { implementationModel: 'sonnet[1m]', labels: ['ui'] }, false, `${OPUS}:visual`],
    ['BULLPEN-639: haiku[1m] asked', { complexity: 8, implementationModel: 'haiku[1m]' }, false, `${OPUS}:default`],
    ['BULLPEN-639: opus[1m] asked', { complexity: 8, implementationModel: 'opus[1m]' }, false, `${OPUS}:default`],
    ['BULLPEN-639: sonnet[1m] asked', { complexity: 8, implementationModel: 'sonnet[1m]' }, false, 'sonnet[1m]:ticket_model'],
    ['BULLPEN-307: visual, sonnet asked', { implementationModel: 'sonnet', labels: ['UI'] }, false, `${OPUS}:visual`],
    ['BULLPEN-307: visual, an Opus id asked is kept', { implementationModel: 'claude-opus-5-5[1m]', labels: ['layout'] }, false, 'claude-opus-5-5[1m]:visual'],
    ['BULLPEN-307: visual, nothing asked', { acceptance: 'The logo.svg is centred' }, false, `${OPUS}:visual`],
    ['BULLPEN-307: protected project wins over visual', { labels: ['visual'] }, true, `${OPUS}:protected_project`],
    ['BULLPEN-307: haiku asked, no description or acceptance', { implementationModel: 'haiku', description: ' ', acceptance: '' }, false, `${OPUS}:unclear`],
    ['BULLPEN-307: haiku asked, labels unreadable', { implementationModel: 'haiku', labelsUnreadable: true }, false, `${OPUS}:unclear`],
  ];
  for (const [name, fields, protectedProject, expected] of cases) {
    const choice = chooseModel({ ...CODE, ...fields }, protectedProject);
    assert.equal(`${choice.model}:${choice.reason}`, expected, name);
  }
  for (const fields of [{ complexity: 1 }, { implementationModel: 'sonnet' }]) {
    assert.deepEqual(chooseModel({ ...CODE, ...fields }, false, true), { model: OPUS, reason: 'sonnet_limit' }, JSON.stringify(fields));
  }
  assert.equal(chooseModel({ ...CODE, implementationModel: 'haiku' }, false, true).model, 'haiku');
});

test('BULLPEN-307: the visual rule: a visual label, or a component, template, stylesheet or image file named in the ticket or edited', () => {
  const tickets: [string, Partial<ModelTicket>, boolean][] = [
    ['code ticket', {}, false], ['label Visual, any case', { labels: ['Visual'] }, true], ['label frontend', { labels: ['frontend'] }, true],
    ['component in the title', { title: 'Fix web/Header.tsx overflow' }, true], ['template in the description', { description: 'Edit templates/home.html' }, true],
    ['scss in the acceptance', { acceptance: 'theme.scss has the new colour' }, true], ['image asset', { description: 'Replace public/hero.webp' }, true],
    ['ts and js files are code', { description: 'Change src/a.ts and scripts/b.mjs' }, false],
    ['a word that only starts like an extension', { description: 'See notes.htmlish and a.css-like name' }, false],
    ['an extension alone is not a file', { description: 'no .css or .tsx files change' }, false],
  ];
  for (const [name, fields, expected] of tickets) assert.equal(isVisualTicket({ ...CODE, ...fields }), expected, name);
  for (const path of ['web/src/App.tsx', 'web/style.CSS', 'docs/shot.png', 'src/icon.svg', 'views/a.hbs']) assert.equal(isVisualPath(path), true, path);
  for (const path of ['src/model.ts', 'README.md', 'src/css-vars.ts', 'package.json']) assert.equal(isVisualPath(path), false, path);
});

test('BULLPEN-639: with settings the configured models run, an unconfigured ticket model is ignored, and protected or unclear tickets stay on Opus', () => {
  applyModelSettings({ revision: 3, models: { ticket_default: 'sonnet', ticket_small: 'haiku', ticket_visual: 'sonnet' } });
  const cases: [string, Partial<ModelTicket> & { complexity?: number }, boolean, string][] = [
    ['default role', { complexity: 8 }, false, `${SONNET}:default`],
    ['small role', { complexity: 1 }, false, 'claude-haiku-5-5:well_scoped'],
    ['visual role', { labels: ['ui'] }, false, `${SONNET}:visual`],
    ['ticket asks for a configured class', { implementationModel: 'haiku' }, false, 'haiku:ticket_model'],
    ['ticket asks for a class no role has', { complexity: 8, implementationModel: 'opus' }, false, `${SONNET}:default`],
    ['visual ticket asks for another class', { implementationModel: 'opus', labels: ['ui'] }, false, `${SONNET}:visual`],
    ['protected', { complexity: 1 }, true, `${OPUS}:protected_project`],
    ['unclear', { description: '', acceptance: '' }, false, `${OPUS}:unclear`],
    ['unclear and visual', { description: '', acceptance: '', labels: ['ui'] }, false, `${OPUS}:unclear`],
    ['haiku[1m] on a visual ticket is not opus', { implementationModel: 'haiku[1m]', labels: ['ui'] }, false, `${SONNET}:visual`],
    ['opus[1m] on a visual ticket is not the configured class', { implementationModel: 'opus[1m]', labels: ['ui'] }, false, `${SONNET}:visual`],
    ['sonnet[1m] on a visual ticket is the configured class', { implementationModel: 'sonnet[1m]', labels: ['ui'] }, false, 'sonnet[1m]:visual'],
    ['haiku[1m] is a configured class', { complexity: 8, implementationModel: 'haiku[1m]' }, false, `${OPUS}:default`],
    ['opus[1m] is not a configured class', { complexity: 8, implementationModel: 'opus[1m]' }, false, `${SONNET}:default`],
    ['sonnet[1m] is a configured class', { complexity: 8, implementationModel: 'sonnet[1m]' }, false, 'sonnet[1m]:ticket_model'],
  ];
  for (const [name, fields, protectedProject, expected] of cases) {
    const choice = chooseModel({ ...CODE, ...fields }, protectedProject);
    assert.equal(`${choice.model}:${choice.reason}`, expected, name);
  }
  applyModelSettings({ revision: 0, models: {} });
});
