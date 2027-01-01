import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkAssumptions, citedTicketIds } from './assumptions.js';
import type { AssumptionFacts, CheckedTicket, CitedTicket } from './assumptions.js';

const PREFIXES = ['POUR', 'BULLPEN'];

function ticket(fields: Partial<CheckedTicket> = {}): CheckedTicket {
  return { id: 'POUR-7', title: 'Show the pour timer on the brew page', description: 'Add a timer.', acceptance: 'The page shows elapsed seconds.', ...fields };
}

function cited(status: string, fields: Partial<CitedTicket> = {}): CitedTicket {
  return { id: 'POUR-3', status, title: 'Pick the timer design', merged: false, dependsOn: [], ...fields };
}

function facts(fields: Partial<AssumptionFacts> = {}): AssumptionFacts {
  return { ticketPrefixes: PREFIXES, cited: [], openTickets: [], ownCommits: [], recentCommits: [], repoFiles: ['src/brew/timer.ts', 'README.md'], ...fields };
}

const found = (input: CheckedTicket, given: AssumptionFacts): string[] => checkAssumptions(input, given).map((finding) => `${finding.kind} ${finding.certainty}`);

test('BULLPEN-266: a stated prerequisite is concrete only when the ticket plainly says so and Workbench contradicts it', () => {
  const cases: [string, string, CitedTicket, string[]][] = [
    ['open', 'Depends on POUR-3.', cited('ready'), ['open_prerequisite concrete']],
    ['open, in a bullet', '- **Blocked by POUR-3**', cited('ready'), ['open_prerequisite concrete']],
    ['cancelled', 'This ticket depends on POUR-3 first.', cited('cancelled'), ['stale_decision concrete']],
    ['not in Workbench', 'Prerequisite: POUR-3', cited('missing'), ['missing_reference concrete']],
    ['done', 'Depends on POUR-3.', cited('done'), []],
    ['merged, waiting for its release', 'Depends on POUR-3.', cited('blocked', { merged: true }), ['open_prerequisite uncertain']],
    ['denied', 'No longer blocked by POUR-3.', cited('ready'), ['open_prerequisite uncertain']],
    ['one of two', 'Depends on POUR-3 or a new design.', cited('ready'), ['open_prerequisite uncertain']],
    ['about another ticket', 'POUR-9 depends on POUR-3.', cited('ready'), ['open_prerequisite uncertain']],
    ['it waits on this ticket', 'Depends on POUR-3.', cited('ready', { dependsOn: ['POUR-7'] }), ['open_prerequisite uncertain']],
    ['it is the parent', 'Depends on POUR-3.', cited('ready', { parentId: 'POUR-7' }), ['open_prerequisite uncertain']],
    ['only cited, cancelled', 'Use the design from POUR-3.', cited('cancelled'), ['stale_decision uncertain']],
    ['only cited, not in Workbench', 'Use the design from POUR-3.', cited('missing'), ['missing_reference uncertain']],
    ['only cited, open', 'Use the design from POUR-3.', cited('ready'), []],
  ];
  for (const [name, description, other, expected] of cases) {
    assert.deepEqual(found(ticket({ description }), facts({ cited: [other] })), expected, name);
  }
  const chain = facts({ cited: [cited('ready', { dependsOn: ['POUR-5'] })], openTickets: [{ id: 'POUR-5', title: 'x', dependsOn: ['POUR-7'] }] });
  assert.deepEqual(found(ticket({ description: 'Depends on POUR-3.' }), chain), ['open_prerequisite uncertain'], 'a loop through a third ticket is never held');
});

test('BULLPEN-266: existing fixes, duplicates, missing files and unverifiable acceptance are flagged as uncertain, with their evidence', () => {
  const cases: [string, Partial<CheckedTicket>, Partial<AssumptionFacts>, string, RegExp][] = [
    ['a commit names it', {}, { ownCommits: [{ sha: 'abc1234', subject: 'POUR-7: timer' }] }, 'existing_fix', /abc1234.*POUR-7: timer/],
    ['a commit reads like it', {}, { recentCommits: [{ sha: 'def5678', subject: 'POUR-2: show a pour timer on the brew page' }] }, 'existing_fix', /def5678/],
    ['a similar open ticket', {}, { openTickets: [{ id: 'POUR-8', title: 'Brew page shows the pour timer' }] }, 'duplicate', /POUR-8.*Brew page/],
    ['a file that moved', { description: 'Fix the tick in src/timer.ts.' }, {}, 'missing_reference', /src\/timer\.ts.*src\/brew\/timer\.ts is/],
    ['a Workbench document', { description: 'Follow DOC-D66AC4222F91.' }, {}, 'missing_reference', /DOC-D66AC4222F91/],
    ['no acceptance', { acceptance: '' }, {}, 'unverifiable_acceptance', /no acceptance/],
    ['vague acceptance', { acceptance: '- Works as expected.\n- Looks good' }, {}, 'unverifiable_acceptance', /Works as expected/],
  ];
  for (const [name, fields, given, kind, evidence] of cases) {
    const findings = checkAssumptions(ticket(fields), facts(given));
    assert.deepEqual(findings.map((finding) => [finding.kind, finding.certainty]), [[kind, 'uncertain']], name);
    assert.match(findings[0]?.evidence ?? '', evidence, name);
  }
});

test('BULLPEN-266: a valid ticket is not flagged', () => {
  const cases: [string, Partial<CheckedTicket>, Partial<AssumptionFacts>][] = [
    ['plain', {}, {}],
    ['a file that exists and one it creates', { description: 'Fix src/brew/timer.ts.\nAdd src/brew/clock.ts.' }, {}],
    ['a path outside the repository layout', { description: 'See docs/plan.md and https://example.test/src/other.ts.' }, {}],
    ['one checkable line beside a vague one', { acceptance: 'Looks good. The page shows elapsed seconds.' }, {}],
    ['a loosely similar title', {}, { openTickets: [{ id: 'POUR-8', title: 'Show the grinder on the brew page' }] }],
    ['BULLPEN-857: an unrelated recent commit', {}, { recentCommits: [{ sha: 'def5678', subject: 'POUR-2: rotate the backup keys every month' }] }],
    ['a similar child ticket', {}, { openTickets: [{ id: 'POUR-8', title: 'Show the pour timer on the brew page', parentId: 'POUR-7' }] }],
  ];
  for (const [name, fields, given] of cases) assert.deepEqual(found(ticket(fields), facts(given)), [], name);
});

test('BULLPEN-266: only ids of known projects are looked up, stated prerequisites first', () => {
  const input = ticket({ description: 'Reads UTF-8 and GPT-5 like POUR-7 and BULLPEN-12.\nDepends on POUR-3 and POUR-4.' });
  assert.deepEqual(citedTicketIds(input, PREFIXES), ['POUR-3', 'POUR-4', 'BULLPEN-12']);
});
