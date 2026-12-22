import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProjectConfig } from '../config.js';
import { capabilityRefusal, preflightTicket } from './preflight.js';
import type { CapabilityReason } from './preflight.js';

const BULLPEN: ProjectConfig = { name: 'bullpen', kind: 'code', workbenchProject: 'bullpen', repo: 'https://github.com/kev/bullpen.git', testCommand: ['npm', 'test'], deploy: { kind: 'keg', kegService: 'bullpen', deployCommand: ['npm', 'run', 'deploy'] } };
const KEGCLAUDE: ProjectConfig = { name: 'kegclaude', kind: 'docs', workbenchProject: 'agentconfig', repo: 'https://github.com/kev/kegclaude.git', testCommand: [], deploy: { kind: 'none' } };
const TV: ProjectConfig = { name: 'tv-notes', kind: 'docs', workbenchProject: 'tv', repo: 'https://github.com/kev/tv-notes.git', testCommand: [], deploy: { kind: 'none' } };
const KEGRUN: ProjectConfig = { name: 'kegrun', kind: 'code', workbenchProject: 'kegrun', repo: 'https://github.com/kev/kegrun.git', testCommand: ['npm', 'test'], deploy: { kind: 'none' } };
const SITE: ProjectConfig = { name: 'site', kind: 'code', workbenchProject: 'site', repo: 'https://github.com/kev/kgeng.dev.git', testCommand: ['npm', 'run', 'build'], deploy: { kind: 'push' } };
const PROJECTS = [BULLPEN, KEGCLAUDE, TV, KEGRUN, SITE];
const PROTECTED = new Set(['bullpen', 'kegclaude']);

function ticket(id: string, description: string, title = 'a ticket', acceptance = 'done when it works') {
  return { id, title, description, acceptance, version: 3 };
}

test('BULLPEN-203: tickets from the 2026-12-14/15 audit are caught before dispatch, with a route', () => {
  const cases: [string, ProjectConfig, ReturnType<typeof ticket>, CapabilityReason, string][] = [
    ['TV-16: code in a docs-only project', TV, ticket('TV-16', 'Write a script that pulls the episode list and add a hook to rebuild the index.'), 'code_in_docs_project', 'config_change'],
    ['AGENTCONFIG-12: code in a protected docs project', KEGCLAUDE, ticket('AGENTCONFIG-12', 'Fix the statusline.sh script so it shows the model.', 'Statusline (code)'), 'code_in_docs_project', 'handoff'],
    ['AGENTCONFIG-41: a skill only on the Mac', KEGCLAUDE, ticket('AGENTCONFIG-41', 'Run the release-notes skill from ~/.claude/skills on Kevin\'s Mac and record what it does.'), 'needs_kevins_mac', 'handoff'],
    ['AGENTCONFIG-42: a bigger model at max effort', KEGCLAUDE, ticket('AGENTCONFIG-42', 'Re-review the router with a bigger model at max effort.'), 'needs_bigger_model', 'handoff'],
    ['KEGRUN-16: a deploy the project lacks', KEGRUN, ticket('KEGRUN-16', 'Ship the new runner and deploy it to the cluster.'), 'no_deploy', 'config_change'],
    ['BULLPEN-191: Bullpen\'s own database', BULLPEN, ticket('BULLPEN-191', 'Count blocked runs per week from Bullpen\'s database and report the top causes.'), 'bullpen_data', 'attach_data'],
    ['BULLPEN-99: a repo that is not a Bullpen project', BULLPEN, ticket('BULLPEN-99', 'Add the relay to the botkit repo so Telegram replies reach Bullpen.'), 'other_repo', 'split_or_link'],
    ['BULLPEN-124: another project\'s repo', BULLPEN, ticket('BULLPEN-124', 'Also change the footer in github.com/kev/kgeng.dev to link Bullpen.'), 'other_repo', 'split_or_link'],
  ];
  for (const [label, project, input, reason, route] of cases) {
    const result = preflightTicket(input, project, PROJECTS, PROTECTED.has(project.name));
    assert.equal(result.verdict, 'unavailable', label);
    assert.equal(result.version, 3, label);
    const gap = result.gaps.find((candidate) => candidate.reason === reason);
    assert.equal(gap?.route, route, `${label}: ${JSON.stringify(result.gaps)}`);
    assert.match(capabilityRefusal(result) ?? '', new RegExp(`^capability_mismatch: .*${reason}`), label);
  }
});

test('BULLPEN-203: supported and unknown tickets are never refused', () => {
  const cases: [string, ProjectConfig, ReturnType<typeof ticket>, 'supported' | 'unknown'][] = [
    ['docs work in a docs project', TV, ticket('TV-20', 'Document how the episode list is built, and fix the broken links in README.md.'), 'supported'],
    ['code and a deploy in a code project with a deploy', BULLPEN, ticket('BULLPEN-300', 'Add a function to the scheduler and self-deploy it.'), 'supported'],
    ['a ticket that cites other tickets as examples', BULLPEN, ticket('BULLPEN-203', '- Needs Kevin\'s Mac: AGENTCONFIG-41.\n- Needs a repo: BULLPEN-99 (botkit repo).\n- machine (container or Kevin\'s Mac)'), 'supported'],
    ['the project\'s own repo and generic repos', BULLPEN, ticket('BULLPEN-301', 'Change the bullpen repo\'s README and keep this repo tidy; nothing in the other repo.'), 'supported'],
    ['code that writes to Bullpen\'s database', BULLPEN, ticket('BULLPEN-302', 'Store each verdict in Bullpen\'s database.'), 'supported'],
    ['no description or acceptance', BULLPEN, ticket('BULLPEN-303', '', 'Do the thing', ''), 'unknown'],
  ];
  for (const [label, project, input, verdict] of cases) {
    const result = preflightTicket(input, project, PROJECTS, PROTECTED.has(project.name));
    assert.equal(result.verdict, verdict, `${label}: ${JSON.stringify(result.gaps)}`);
    assert.equal(capabilityRefusal(result), undefined, label);
  }
});

test('BULLPEN-203 (review): a negated or documentation-only keyword does not refuse a ticket', () => {
  const negated = ticket('BULLPEN-310', 'Change the bullpen README. No deploy needed; the change is docs only.');
  const documented = ticket('BULLPEN-311', 'Document how the service is deployed in the bullpen README.');
  for (const [label, input] of [['negated deploy', negated], ['documented deploy', documented], ...['Docs: how we deploy to Keg.', 'Explain the process: deploy, rollback, verify.', 'Do not run any of these: deploy, migrate, reset.', 'Never touch prod, e.g. deploy or restart.'].map((text) => [text, ticket('BULLPEN-330', text)] as const)] as const) {
    const result = preflightTicket(input, KEGCLAUDE, PROJECTS, PROTECTED.has(KEGCLAUDE.name));
    assert.equal(capabilityRefusal(result), undefined, label);
  }
});

test('BULLPEN-312: a documentation or negation word in an earlier clause does not hide a later deploy', () => {
  for (const description of ['Document the README setup. Deploy the new build to Keg.', 'Do not skip the lint step here. Deploy the new build to Keg.']) {
    const result = preflightTicket(ticket('BULLPEN-320', description), KEGCLAUDE, PROJECTS, PROTECTED.has(KEGCLAUDE.name));
    assert.equal(capabilityRefusal(result)?.includes('no_deploy') ?? false, true, description);
  }
});

test('BULLPEN-203 (review): a dotted repo name is matched whole, not cut at its first dot', () => {
  const result = preflightTicket(ticket('BULLPEN-312', 'Change the kgeng.dev repo: https://github.com/kev/kgeng.dev.git README.'), BULLPEN, PROJECTS, PROTECTED.has(BULLPEN.name));
  assert.notEqual(result.verdict, undefined);
  assert.doesNotMatch(capabilityRefusal(result) ?? '', /kgeng(?!\.dev)/, 'the name is not cut short');
});

test('BULLPEN-203 (review 4): a repo URL at the end of a sentence keeps only the repo name', () => {
  const result = preflightTicket(ticket('BULLPEN-313', 'Fix the footer link in https://github.com/kev/bullpen.'), BULLPEN, PROJECTS, PROTECTED.has(BULLPEN.name));
  assert.equal(capabilityRefusal(result), undefined, 'the repo is bullpen, not bullpen.');
});
