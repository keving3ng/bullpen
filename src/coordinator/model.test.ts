import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseModel, isVisualPath, isVisualTicket } from './model.js';
import type { ModelTicket } from './model.js';

const OPUS = 'claude-opus-5-5';
/** A pure code ticket: nothing in it is visual, and it says enough to tell. */
const CODE: ModelTicket = { title: 'Retry the Workbench claim', labels: ['bug'], description: 'Fix src/clients/workbench.ts', acceptance: 'A test covers it' };

test('BULLPEN-71, BULLPEN-173, BULLPEN-307: Opus unless a clear code ticket names Opus or Haiku; Sonnet is refused; protected projects and visual or unclear tickets stay on Opus', () => {
  const cases: [string, Partial<ModelTicket> & { complexity?: number }, boolean, string][] = [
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
    // BULLPEN-307: visual work runs on the frontier model whatever the ticket asks for or how small it is.
    ['BULLPEN-307: visual label, haiku asked', { implementationModel: 'haiku', labels: ['visual'], complexity: 1 }, false, `${OPUS}:visual`],
    ['BULLPEN-307: stylesheet named, haiku asked', { implementationModel: 'claude-haiku-5-5', description: 'Tighten web/app.css spacing' }, false, `${OPUS}:visual`],
    ['BULLPEN-307: visual, sonnet asked', { implementationModel: 'sonnet', labels: ['UI'] }, false, `${OPUS}:visual`],
    ['BULLPEN-307: visual, an Opus id asked is kept', { implementationModel: 'claude-opus-5-5[1m]', labels: ['layout'] }, false, 'claude-opus-5-5[1m]:visual'],
    ['BULLPEN-307: visual, nothing asked', { acceptance: 'The logo.svg is centred' }, false, `${OPUS}:visual`],
    ['BULLPEN-307: protected project wins over visual', { labels: ['visual'] }, true, `${OPUS}:protected_project`],
    // BULLPEN-307: too little to tell whether it is visual: not trusted to Haiku.
    ['BULLPEN-307: haiku asked, no description or acceptance', { implementationModel: 'haiku', description: ' ', acceptance: '' }, false, `${OPUS}:unclear`],
    ['BULLPEN-307: haiku asked, labels unreadable', { implementationModel: 'haiku', labelsUnreadable: true }, false, `${OPUS}:unclear`],
  ];
  for (const [name, fields, protectedProject, expected] of cases) {
    const choice = chooseModel({ ...CODE, ...fields }, protectedProject);
    assert.equal(`${choice.model}:${choice.reason}`, expected, name);
  }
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
