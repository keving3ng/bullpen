import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProjectConfig } from '../../config.js';
import { refuseHeldProject } from '../../dispatch-authority.js';
import { openDatabase } from '../../store/db.js';
import { appendEvent } from '../../store/events.js';
import { Redactor } from '../../store/redact.js';
import type { HousekeepingContext, HousekeepingHost, LeftoverWorkDir } from '../task.js';
import { task } from './merged-branches.js';

const NOW = new Date('2026-12-28T15:00:00Z');
const OLD = '2026-12-01T00:00:00Z';
const YESTERDAY = '2026-12-27T15:00:00Z';
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const SITE: ProjectConfig = { name: 'site', kind: 'code', workbenchProject: 'site', repo: 'https://github.com/kev/site.git', testCommand: ['true'], deploy: { kind: 'push' } };
const COPY: LeftoverWorkDir = { project: 'site', ticket: 'SITE-7', workDir: '/data/repos/site--SITE-7' };

interface FakePull { state: 'open' | 'closed'; head: string; base: string; sha: string; mergedAt: string | null; headRepo?: string }

interface World {
  branch: string;
  defaultBranch: string;
  contained: boolean;
  protectedFlag: boolean;
  rulesetRules: unknown[];
  pulls: FakePull[];
  committedAt: string;
  pushedAt: string;
  runs: Array<{ project: string; ticket: string; branch: string | undefined }>;
  leftovers: LeftoverWorkDir[];
  archived: boolean;
  broken: string;
  exists: boolean;
  copyStuck: boolean;
}

const MERGED_WORLD: World = {
  branch: 'fix/old', defaultBranch: 'main', contained: true, protectedFlag: false, rulesetRules: [], pulls: [], committedAt: OLD, pushedAt: OLD,
  runs: [], leftovers: [], archived: false, broken: '-', exists: true, copyStuck: false,
};

function githubAnswer(world: World, url: URL): unknown {
  const path = url.pathname.replace('/repos/kev/site', '');
  const query = url.searchParams;
  if (path.startsWith(world.broken)) return undefined;
  if (path === '') return { default_branch: world.defaultBranch, archived: world.archived };
  const names = [...new Set(['main', world.defaultBranch, ...(world.exists ? [world.branch] : [])])];
  if (path === '/branches') return names.map((name) => ({ name, commit: { sha: SHA } }));
  if (path.startsWith('/branches/')) return { protected: world.protectedFlag, commit: { commit: { committer: { date: world.committedAt } } } };
  if (path.startsWith('/rules/branches/')) return world.rulesetRules;
  if (path === '/activity') return [{ timestamp: world.pushedAt }];
  if (path.startsWith('/compare/')) return { ahead_by: world.contained ? 0 : 2 };
  if (path !== '/pulls') return undefined;
  return world.pulls
    .filter((pull) => pull.state === query.get('state') && (query.get('head') ?? `kev:${pull.head}`) === `kev:${pull.head}` && (query.get('base') ?? pull.base) === pull.base)
    .map((pull) => ({ merged_at: pull.mergedAt, head: { ref: pull.head, sha: pull.sha, repo: { full_name: pull.headRepo ?? 'kev/site' } }, base: { ref: pull.base } }));
}

function setup(changes: Partial<World> = {}, projects: ProjectConfig[] = [SITE]): { world: World; context: HousekeepingContext; deleted: string[]; pruned: string[]; tokens: string[] } {
  const world: World = { ...MERGED_WORLD, ...changes };
  const deleted: string[] = [];
  const pruned: string[] = [];
  const tokens: string[] = [];
  const host: HousekeepingHost = {
    branchesInUse: async () => world.runs,
    leftoverWorkDirs: () => world.leftovers,
    cleanupLeftoverWorkDirs: async (only) => {
      if (world.copyStuck) return [];
      pruned.push(...only);
      return [...only];
    },
    deleteRemoteBranch: async (project, branch, sha) => { deleted.push(`${project} ${branch} ${sha}`); },
  };
  const fakeFetch: typeof fetch = async (input) => {
    const answer = githubAnswer(world, new URL(input instanceof Request ? input.url : input));
    return new Response(JSON.stringify(answer ?? {}), { status: answer === undefined ? 500 : 200 });
  };
  const context: HousekeepingContext = {
    db: openDatabase(':memory:'), redactor: new Redactor(), now: () => NOW, fetch: fakeFetch, projects: () => projects, host,
    githubToken: async (project) => { tokens.push(project.name); return 'token'; },
    isHeld: (project) => refuseHeldProject({ projectId: project.workbenchProject }, project) !== undefined,
  };
  return { world, context, deleted, pruned, tokens };
}

const MERGED_PULL: FakePull = { state: 'closed', head: 'fix/old', base: 'main', sha: SHA, mergedAt: OLD };

const EXCLUSIONS: Array<[string, Partial<World>, string]> = [
  ['the default branch', { branch: 'trunk', defaultBranch: 'trunk' }, 'is the default branch'],
  ['main when it is not the default branch', { branch: 'main', defaultBranch: 'trunk' }, 'is the default branch'],
  ['commits that are not on the default branch', { contained: false }, 'is not fully merged'],
  ['a pull request closed without merging', { contained: false, pulls: [{ ...MERGED_PULL, mergedAt: null }] }, 'is not fully merged'],
  ['commits pushed after its pull request was merged', { contained: false, pulls: [{ ...MERGED_PULL, sha: OTHER_SHA }] }, 'is not fully merged'],
  ['a pull request merged into another branch', { contained: false, pulls: [{ ...MERGED_PULL, base: 'next' }] }, 'is not fully merged'],
  ['a fork\'s merged pull request of the same name', { contained: false, pulls: [{ ...MERGED_PULL, headRepo: 'evil/site' }] }, 'is not fully merged'],
  ['branch protection', { protectedFlag: true }, 'is protected'],
  ['a ruleset that applies to it', { rulesetRules: [{ type: 'deletion' }] }, 'is protected'],
  ['an open pull request from it', { pulls: [{ ...MERGED_PULL, state: 'open', mergedAt: null }] }, 'has an open pull request'],
  ['an open pull request into it', { pulls: [{ ...MERGED_PULL, state: 'open', head: 'stacked', base: 'fix/old', mergedAt: null }] }, 'has an open pull request'],
  ['a commit in the last 3 days', { committedAt: YESTERDAY }, 'had activity in the last 3 days'],
  ['a push of an old commit in the last 3 days', { pushedAt: YESTERDAY }, 'had activity in the last 3 days'],
  ['a merge in the last 3 days', { contained: false, pulls: [{ ...MERGED_PULL, mergedAt: YESTERDAY }] }, 'had activity in the last 3 days'],
  ['a running coordinator with it checked out', { runs: [{ project: 'site', ticket: 'SITE-1', branch: 'fix/old' }] }, 'is used by a running coordinator'],
  ['a running coordinator whose ticket it names', { branch: 'site-7-header', runs: [{ project: 'site', ticket: 'SITE-7', branch: undefined }] }, 'is used by a running coordinator'],
];

for (const [reason, change, rule] of EXCLUSIONS) {
  test(`BULLPEN-212: a branch with ${reason} is kept, when listed and again right before the delete`, async () => {
    const listed = setup(change);
    const plan = await task.plan(listed.context);
    assert.deepEqual(plan.removable, []);
    assert.deepEqual(plan.problems, []);
    assert.equal(plan.kept.find((item) => item.key.startsWith(`branch kev/site ${listed.world.branch} `))?.rule, rule);

    if (rule === 'is the default branch') return;
    const later = setup({ branch: listed.world.branch });
    const [item] = (await task.plan(later.context)).removable;
    Object.assign(later.world, change);
    assert.deepEqual(await item?.remove(), { kind: 'kept', rule });
    assert.deepEqual(later.deleted, []);
  });
}

test('BULLPEN-212: an old merged branch is deleted at the commit that was checked; planning alone deletes nothing', async () => {
  const cases: Array<[string, Partial<World>]> = [
    ['every commit on the default branch', {}],
    ['squash-merged pull request', { contained: false, pulls: [MERGED_PULL] }],
    ['another project\'s run of a like-named ticket', { branch: 'site-7-header', runs: [{ project: 'other', ticket: 'SITE-7', branch: 'site-7-header' }] }],
    ['a run of a longer ticket number', { branch: 'site-7-header', runs: [{ project: 'site', ticket: 'SITE-70', branch: undefined }] }],
  ];
  for (const [name, change] of cases) {
    const { world, context, deleted } = setup(change);
    const plan = await task.plan(context);
    assert.deepEqual(plan.removable.map((item) => [item.group, item.label]), [['site', world.branch]], name);
    assert.deepEqual(deleted, [], name);
    assert.deepEqual(await plan.removable[0]?.remove(), { kind: 'removed', problem: undefined }, name);
    assert.deepEqual(deleted, [`site ${world.branch} ${SHA}`], name);
  }
});

test('BULLPEN-212: a check GitHub does not answer keeps the branch and is reported', async () => {
  for (const broken of ['/compare/', '/branches/', '/rules/', '/pulls', '/activity']) {
    const { context } = setup({ broken });
    const plan = await task.plan(context);
    assert.deepEqual(plan.removable, [], broken);
    assert.ok(plan.problems.some((problem) => problem.includes('fix/old') && problem.includes('HTTP 500')), broken);
  }
  const unlisted = await task.plan(setup({ broken: '/branches' }).context);
  assert.match(unlisted.problems.join(), /^site: could not list branches: GitHub HTTP 500/);
});

test('BULLPEN-212: a shared repository is read once and kept in use by either project; prototypes, other hosts and archived repositories are left out', async () => {
  const twin: ProjectConfig = { ...SITE, name: 'site-docs' };
  const shared = setup({ runs: [{ project: 'site-docs', ticket: 'DOCS-1', branch: 'fix/old' }] }, [SITE, twin, { ...SITE, name: 'proto', prototype: 'proto', repo: 'https://github.com/kev/proto' }, { ...SITE, name: 'lab', repo: 'https://gitlab.com/kev/lab' }]);
  const plan = await task.plan(shared.context);
  assert.deepEqual(shared.tokens, ['site']);
  assert.ok(plan.kept.some((item) => item.rule === 'is used by a running coordinator'));
  assert.deepEqual(await task.plan(setup({ archived: true }).context), { removable: [], kept: [], problems: [] });
});

test('BULLPEN-212: deleting a branch prunes its local work copy, and a copy that cannot go is reported with the branch still counted as deleted', async () => {
  const other: LeftoverWorkDir = { project: 'site', ticket: 'SITE-8', workDir: '/data/repos/site--SITE-8' };
  for (const copyStuck of [false, true]) {
    const { context, deleted, pruned } = setup({ branch: 'bullpen/SITE-7', leftovers: [COPY, other], copyStuck });
    const plan = await task.plan(context);
    assert.deepEqual(plan.removable.map((item) => item.label), ['bullpen/SITE-7']);
    const outcome = await plan.removable[0]?.remove();
    assert.equal(outcome?.kind, 'removed');
    assert.equal(deleted.length, 1);
    assert.deepEqual(pruned, copyStuck ? [] : [COPY.workDir]);
    if (copyStuck) assert.match(String(outcome?.kind === 'removed' && outcome.problem), /kept the local work copy of SITE-7/);
  }
});

test('BULLPEN-212: a local work copy goes when its merged branch is already gone from GitHub, and stays when the branch was never merged or is in use', async () => {
  const gone: Partial<World> = { exists: false, leftovers: [COPY] };
  const merged = { ...MERGED_PULL, head: 'bullpen/SITE-7' };
  const cases: Array<[string, Partial<World>, boolean, string[]]> = [
    ['its pull request was merged', { ...gone, pulls: [merged] }, false, ['local work copy of SITE-7']],
    ['housekeeping deleted the branch before', gone, true, ['local work copy of SITE-7']],
    ['no sign the branch was ever merged', gone, false, []],
    ['in use', { ...gone, pulls: [merged], runs: [{ project: 'site', ticket: 'SITE-7', branch: undefined }] }, false, []],
  ];
  for (const [name, change, deletedBefore, expected] of cases) {
    const { context, pruned, deleted } = setup(change);
    if (deletedBefore) appendEvent(context.db, context.redactor, { actor: 'bullpen', kind: 'housekeeping', payload: { action: 'removed', key: `branch kev/site bullpen/SITE-7 ${SHA}` } });
    const plan = await task.plan(context);
    assert.deepEqual(plan.removable.map((item) => item.label), expected, name);
    for (const item of plan.removable) await item.remove();
    assert.deepEqual(pruned, expected.length === 0 ? [] : [COPY.workDir], name);
    assert.deepEqual(deleted, [], name);
  }
});

test('no branch or work copy of a held project is listed, also when another project shares its repository', async () => {
  const held: ProjectConfig = { ...SITE, name: 'volley', workbenchProject: 'openvball' };
  for (const projects of [[held], [SITE, held]]) {
    const s = setup({ leftovers: [COPY] }, projects);
    const plan = await task.plan(s.context);
    assert.deepEqual([plan.removable, plan.kept, plan.problems, s.tokens], [[], [], [], []]);
  }
});

test('BULLPEN infra path: branches of a side-branch project, which Bullpen only reads and pushes, are never swept', async () => {
  const { context, deleted } = setup({}, [{ ...SITE, name: 'infra', sideBranch: true }]);
  const plan = await task.plan(context);
  assert.deepEqual([plan.removable, deleted], [[], []]);
});
