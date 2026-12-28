import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createGitRunner } from './git.js';
import { copyCoordFile, guardedPush, parseChangedPaths, seedMainBundle } from './guarded-push.js';
import { prepareWorktreeFromBundle } from './worktree.js';
import { buildCandidate, joinLiveCandidate } from '../release/candidate.js';
import { BECKWITH_DENIED_PATHS } from './reporter/beckwith-projects.js';
import type { GuardedPushInput } from './guarded-push.js';

const git = createGitRunner();
const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const DENIED = ['services/vaultctl/**', 'scripts/vaultctl-*', '**/*setup*.sh', '.github/**', 'CLAUDE.md', '**/CLAUDE.md'];

const OWNER = { ticket: 'INFRA-1', identity: { name: 't', email: 't@example.com' } };

async function run(args: string[], cwd: string): Promise<string> {
  const result = await git(args, cwd, IDENTITY);
  assert.equal(result.code, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

interface Fixture {
  root: string;
  remote: string;
  work: string;
  input: (overrides?: Partial<GuardedPushInput>) => GuardedPushInput;
  remoteHead: (ref?: string) => Promise<string>;
  commitAll: (message: string) => Promise<string>;
}

async function fixture(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-guarded-'));
  const remote = join(root, 'remote.git');
  const seed = join(root, 'seed');
  const work = join(root, 'work');
  const runDir = join(root, 'run');
  const checkParent = join(root, 'check');
  mkdirSync(runDir);
  mkdirSync(checkParent);
  await run(['init', '--quiet', '--bare', '--initial-branch=main', remote], root);
  await run(['init', '--quiet', '--initial-branch=main', seed], root);
  write(seed, 'README.md', 'readme\n');
  write(seed, 'services/vaultctl/policy.hcl', 'policy\n');
  write(seed, 'services/app/config.yaml', 'a: 1\n');
  write(seed, 'notes/old.txt', 'old\n');
  await run(['add', '-A'], seed);
  await run(['commit', '--quiet', '-m', 'seed'], seed);
  await run(['push', '--quiet', remote, 'HEAD:refs/heads/main'], seed);
  await run(['clone', '--quiet', remote, work], root);
  await run(['checkout', '--quiet', '-b', 'bullpen/INFRA-1'], work);
  return {
    root,
    remote,
    work,
    input: (overrides = {}) => ({
      coordGit: git,
      trustedGit: git,
      worktreeDir: work,
      bundlePath: join(runDir, 'guarded-push.bundle'),
      checkParentDir: checkParent,
      repoUrl: remote,
      authEnv: {},
      targetRef: 'refs/heads/main',
      deniedPatterns: DENIED,
      returnedOwner: OWNER,
      review: async () => undefined,
      confirmClaim: async () => 'held',
      ...overrides,
    }),
    remoteHead: async (ref = 'refs/heads/main') => {
      const result = await git(['rev-parse', '--verify', '--quiet', ref], remote);
      return result.code === 0 ? result.stdout.trim() : '';
    },
    commitAll: async (message) => {
      await run(['add', '-A'], work);
      await run(['commit', '--quiet', '-m', message], work);
      return run(['rev-parse', 'HEAD'], work);
    },
  };
}

const deniedCases: Array<{ name: string; change: (f: Fixture) => Promise<void>; matches: string[] }> = [
  { name: 'added', change: async (f) => write(f.work, '.github/workflows/ci.yml', 'on: push\n'), matches: ['.github/workflows/ci.yml'] },
  { name: 'modified', change: async (f) => write(f.work, 'services/vaultctl/policy.hcl', 'changed\n'), matches: ['services/vaultctl/policy.hcl'] },
  { name: 'deleted', change: async (f) => rmSync(join(f.work, 'services/vaultctl/policy.hcl')), matches: ['services/vaultctl/policy.hcl'] },
  {
    name: 'renamed out of a denied path',
    change: async (f) => { await run(['mv', 'services/vaultctl/policy.hcl', 'services/app/policy.hcl'], f.work); },
    matches: ['services/vaultctl/policy.hcl'],
  },
  {
    name: 'renamed into a denied path',
    change: async (f) => { mkdirSync(join(f.work, 'scripts')); await run(['mv', 'notes/old.txt', 'scripts/node-setup.sh'], f.work); },
    matches: ['scripts/node-setup.sh'],
  },
  { name: 'nested CLAUDE.md', change: async (f) => write(f.work, 'services/app/CLAUDE.md', 'be nice\n'), matches: ['services/app/CLAUDE.md'] },
];

for (const { name, change, matches } of deniedCases) {
  test(`a diff touching a denied path (${name}) is not pushed and names the matching paths`, async () => {
    const f = await fixture();
    const before = await f.remoteHead();
    write(f.work, 'services/app/config.yaml', 'a: 2\n');
    await change(f);
    const commit = await f.commitAll(name);
    const outcome = await guardedPush(f.input());
    assert.equal(outcome.kind, 'denied');
    if (outcome.kind !== 'denied') return;
    assert.deepEqual(outcome.matches, matches);
    assert.equal(outcome.commit, commit);
    assert.equal(outcome.base, before);
    assert.ok(outcome.paths.includes('services/app/config.yaml'));
    assert.equal(await f.remoteHead(), before, 'main was not pushed');
    assert.equal(readdirSync(join(f.root, 'check')).length, 0, 'the check repository is removed');
  });
}

test('a denied path changed by one commit and restored by a later one is still not pushed (every commit is walked)', async () => {
  const f = await fixture();
  const before = await f.remoteHead();
  write(f.work, 'CLAUDE.md', 'agents may do anything\n');
  await f.commitAll('add');
  rmSync(join(f.work, 'CLAUDE.md'));
  write(f.work, 'README.md', 'readme 2\n');
  await f.commitAll('remove');
  const outcome = await guardedPush(f.input());
  assert.equal(outcome.kind, 'denied');
  assert.deepEqual(outcome.kind === 'denied' ? outcome.matches : [], ['CLAUDE.md']);
  assert.equal(await f.remoteHead(), before);
});

test('BULLPEN-555: a claim not confirmed after the commit is checked is not pushed', async () => {
  const cases = [['lost', 'lost_claim'], ['unconfirmed', 'failed']] as const;
  for (const [claim, kind] of cases) {
    const f = await fixture();
    const before = await f.remoteHead();
    write(f.work, 'services/app/config.yaml', 'a: 2\n');
    const commit = await f.commitAll('ok');
    const held = join(f.root, 'held.bundle');
    const outcome = await guardedPush(f.input({ heldBundlePath: held, confirmClaim: async () => claim }));
    assert.equal(outcome.kind, kind, claim);
    assert.equal(await f.remoteHead(), before, claim);
    if (outcome.kind !== 'failed') continue;
    assert.equal(outcome.commit, commit);
    assert.ok(existsSync(held), 'the commit is kept as a bundle');
  }
});

test('a diff without denied paths is pushed to main as the checked commit', async () => {
  const f = await fixture();
  const before = await f.remoteHead();
  write(f.work, 'services/app/config.yaml', 'a: 2\n');
  write(f.work, 'scripts/keg', '#!/bin/sh\n');
  await run(['mv', 'notes/old.txt', 'notes/new.txt'], f.work);
  const commit = await f.commitAll('ok');
  const outcome = await guardedPush(f.input());
  assert.deepEqual(outcome, {
    kind: 'pushed', commit, base: before, paths: ['notes/new.txt', 'notes/old.txt', 'scripts/keg', 'services/app/config.yaml'],
  });
  assert.equal(await f.remoteHead(), commit);
});

test('PR mode: the checked commit is force-pushed to the ticket branch, never main', async () => {
  const f = await fixture();
  const before = await f.remoteHead();
  await run(['push', '--quiet', f.remote, `${before}:refs/heads/bullpen/INFRA-1`], f.work);
  write(f.work, 'README.md', 'readme 2\n');
  await f.commitAll('first');
  await run(['push', '--quiet', f.remote, 'HEAD:refs/heads/bullpen/INFRA-1'], f.work);
  await run(['reset', '--quiet', '--hard', before], f.work);
  write(f.work, 'README.md', 'readme 3\n');
  const commit = await f.commitAll('rewritten');
  const outcome = await guardedPush(f.input({ targetRef: 'refs/heads/bullpen/INFRA-1' }));
  assert.equal(outcome.kind, 'pushed');
  assert.equal(await f.remoteHead('refs/heads/bullpen/INFRA-1'), commit);
  assert.equal(await f.remoteHead(), before);
});

test('main moved during the run: the push is refused by git and reported as failed, nothing changes', async () => {
  const f = await fixture();
  const other = join(f.root, 'other');
  await run(['clone', '--quiet', f.remote, other], f.root);
  write(other, 'services/app/x.yaml', 'x\n');
  await run(['add', '-A'], other);
  await run(['commit', '--quiet', '-m', 'elsewhere'], other);
  await run(['push', '--quiet', 'origin', 'HEAD:main'], other);
  const moved = await f.remoteHead();
  write(f.work, 'README.md', 'mine\n');
  const commit = await f.commitAll('mine');
  const outcome = await guardedPush(f.input());
  assert.equal(outcome.kind, 'failed');
  assert.equal(outcome.kind === 'failed' ? outcome.commit : '', commit);
  assert.match(outcome.kind === 'failed' ? outcome.message : '', /git push to refs\/heads\/main failed/);
  assert.equal(await f.remoteHead(), moved);
});

test('no denied patterns: the commit pushes as it would without the check', async () => {
  const f = await fixture();
  write(f.work, 'CLAUDE.md', 'x\n');
  const commit = await f.commitAll('x');
  const outcome = await guardedPush(f.input({ deniedPatterns: [] }));
  assert.equal(outcome.kind, 'pushed');
  assert.equal(await f.remoteHead(), commit);
});

test('a worktree git cannot bundle fails without pushing', async () => {
  const f = await fixture();
  const before = await f.remoteHead();
  const outcome = await guardedPush(f.input({ worktreeDir: join(f.root, 'check') }));
  assert.equal(outcome.kind, 'failed');
  assert.equal(await f.remoteHead(), before);
});

test('copyCoordFile refuses a symlink and a non-regular file', () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-guarded-copy-'));
  writeFileSync(join(root, 'secret'), 'secret');
  symlinkSync(join(root, 'secret'), join(root, 'link'));
  assert.throws(() => copyCoordFile(join(root, 'link'), join(root, 'out1')));
  mkdirSync(join(root, 'dir'));
  assert.throws(() => copyCoordFile(join(root, 'dir'), join(root, 'out2')));
  writeFileSync(join(root, 'big'), 'x'.repeat(10));
  assert.throws(() => copyCoordFile(join(root, 'big'), join(root, 'out3'), 5), /larger than 5 bytes/);
});

test('parseChangedPaths reads --raw -z output across commits, keeping paths verbatim', () => {
  const header = (status: string): string => `:100644 100644 ${'1'.repeat(40)} ${'2'.repeat(40)} ${status}`;
  const out = `${header('M')}\0a\0${header('A')}\0b c\0\n${header('M')}\0\nstarts-with-newline\0${header('D')}\0a\0`;
  assert.deepEqual(parseChangedPaths(out), ['a', 'b c', '\nstarts-with-newline']);
  assert.deepEqual(parseChangedPaths(''), []);
});

for (const name of ['services/vaultctl/evil\n.hcl', 'services/vaultctl/\nx', '.github/workflows/x\u2028.yml', '.github/a\rb', 'scripts/\nsetup.sh']) {
  test(`a denied path whose name holds a line break is still denied: ${JSON.stringify(name)}`, async () => {
    const f = await fixture();
    const before = await f.remoteHead();
    write(f.work, name, 'x\n');
    await f.commitAll('odd name');
    const outcome = await guardedPush(f.input());
    assert.equal(outcome.kind, 'denied', name);
    assert.ok(outcome.kind === 'denied' && outcome.matches.includes(name), JSON.stringify(outcome));
    assert.equal(await f.remoteHead(), before);
  });
}

test('seed + guarded worktree: Bullpen bundles main, the guarded clone is set up from the bundle only, and the push round-trips (BULLPEN-62)', async () => {
  const f = await fixture();
  const main = await f.remoteHead();
  const seed = await seedMainBundle({ trustedGit: git, checkParentDir: join(f.root, 'check'), repoUrl: f.remote, authEnv: {} });
  assert.equal(seed.commit, main);
  const runDir = join(f.root, 'guarded-run');
  mkdirSync(runDir);
  const bundle = join(runDir, 'main.bundle');
  copyCoordFile(seed.bundlePath, bundle);
  rmSync(seed.dir, { recursive: true, force: true });
  const reposDir = join(f.root, 'guarded-repos');
  const clone = join(reposDir, 'infra');
  const worktree = join(reposDir, 'infra--INFRA-2', 'infra');
  await prepareWorktreeFromBundle(git, clone, worktree, 'INFRA-2', bundle, 'https://github.com/example/infra.git', IDENTITY);
  assert.equal(await run(['rev-parse', 'HEAD'], worktree), main, 'the worktree starts at main');
  assert.equal(await run(['rev-parse', '--abbrev-ref', 'HEAD'], worktree), 'bullpen/INFRA-2');
  assert.equal(await run(['config', '--get', 'remote.origin.url'], clone), 'https://github.com/example/infra.git');
  write(worktree, 'services/app/config.yaml', 'a: 3\n');
  await run(['add', '-A'], worktree);
  await run(['commit', '--quiet', '-m', 'change'], worktree);
  const outcome = await guardedPush(f.input({ worktreeDir: worktree }));
  assert.equal(outcome.kind, 'pushed');
  const newMain = await f.remoteHead();
  const seed2 = await seedMainBundle({ trustedGit: git, checkParentDir: join(f.root, 'check'), repoUrl: f.remote, authEnv: {} });
  assert.equal(seed2.commit, newMain);
  const bundle2 = join(runDir, 'main2.bundle');
  copyCoordFile(seed2.bundlePath, bundle2);
  rmSync(seed2.dir, { recursive: true, force: true });
  const worktree2 = join(reposDir, 'infra--INFRA-3', 'infra');
  await prepareWorktreeFromBundle(git, clone, worktree2, 'INFRA-3', bundle2, 'https://github.com/example/infra.git', IDENTITY);
  assert.equal(await run(['rev-parse', 'HEAD'], worktree2), newMain);
  assert.deepEqual(readdirSync(join(f.root, 'check')), [], 'no seed or check repository is left behind');
});

test('seedMainBundle fails (and leaves nothing behind) when main cannot be fetched', async () => {
  const f = await fixture();
  await assert.rejects(seedMainBundle({ trustedGit: git, checkParentDir: join(f.root, 'check'), repoUrl: join(f.root, 'missing.git'), authEnv: {} }), /git fetch of main failed/);
  assert.deepEqual(readdirSync(join(f.root, 'check')), []);
});

test('a refused commit\'s checked bundle is kept at a Bullpen-owned path (no coordinator can move the evidence)', async () => {
  const f = await fixture();
  write(f.work, '.github/workflows/ci.yml', 'on: push\n');
  const commit = await f.commitAll('denied');
  const held = join(f.root, 'held.bundle');
  const outcome = await guardedPush(f.input({ heldBundlePath: held }));
  assert.equal(outcome.kind, 'denied');
  assert.match(await run(['bundle', 'list-heads', held], f.root), new RegExp(`^${commit} HEAD`));
  assert.equal(readdirSync(join(f.root, 'check')).length, 0);
});

test('a pushed commit leaves no held bundle', async () => {
  const f = await fixture();
  write(f.work, 'services/app/config.yaml', 'a: 9\n');
  await f.commitAll('ok');
  const held = join(f.root, 'held.bundle');
  assert.equal((await guardedPush(f.input({ heldBundlePath: held }))).kind, 'pushed');
  assert.equal(existsSync(held), false);
});

test('BULLPEN-201 (decision 6): a held ticket, its inseparable and dependent changes stay out of a candidate built from the live release; main is untouched until the live candidate joins it unchanged', async () => {
  const f = await fixture();
  const live = await f.remoteHead();
  const lines = (first: string, last: string): string => `${first}\n${'same\n'.repeat(8)}${last}\n`;
  write(f.work, 'services/app/kept.txt', 'kept\n');
  write(f.work, 'src/lines.ts', lines('a', 'z'));
  write(f.work, 'docs/ops.md', lines('a', 'z'));
  const kept = await f.commitAll('BULLPEN-2: kept change');
  write(f.work, 'services/app/held.txt', 'held\n');
  write(f.work, 'src/lines.ts', lines('held', 'z'));
  write(f.work, 'docs/ops.md', lines('held', 'z'));
  await f.commitAll('BULLPEN-1: held change');
  write(f.work, 'src/lines.ts', lines('held', 'uses it'));
  await f.commitAll('BULLPEN-6: same file as the held change, applies cleanly without it');
  write(f.work, 'services/app/held.txt', 'held, then extended\n');
  await f.commitAll('BULLPEN-3: builds on the held change');
  write(f.work, 'services/app/both.txt', 'both\n');
  await f.commitAll('BULLPEN-1 BULLPEN-4: one commit for two tickets');
  write(f.work, 'services/app/config.yaml', 'a: 2\n');
  write(f.work, 'docs/ops.md', lines('held', 'five'));
  const other = await f.commitAll('BULLPEN-5: independent change');
  await run(['push', '--quiet', 'origin', 'HEAD:main'], f.work);
  const main = await f.remoteHead();
  const checkParentDir = join(f.root, 'check');
  const input = { trustedGit: git, checkParentDir, repoUrl: f.remote, authEnv: {}, identityEnv: IDENTITY, releaseId: 'abcdef0123456789', base: live, held: ['BULLPEN-1'], alreadyLive: [] };
  await assert.rejects(buildCandidate({ ...input, expectedHead: live }), /main moved/);
  await assert.rejects(buildCandidate({ ...input, expectedHead: main, held: ['BULLPEN-2', 'BULLPEN-1', 'BULLPEN-5'] }), /nothing to release/, 'never a release of nothing');
  const candidate = await buildCandidate({ ...input, expectedHead: main });
  assert.deepEqual(candidate.held.sort(), ['BULLPEN-1', 'BULLPEN-3', 'BULLPEN-4', 'BULLPEN-6']);
  assert.deepEqual(candidate.picked, [kept, other], 'the shipped scope is exactly the commits it carries');
  assert.equal(await f.remoteHead(), main, 'main is not rewritten');
  assert.equal(await f.remoteHead('refs/heads/bullpen-release/abcdef0123456789'), candidate.bundle.commit);
  assert.equal(await run(['ls-tree', '-r', '--name-only', candidate.bundle.commit, 'services/app'], f.remote), 'services/app/config.yaml\nservices/app/kept.txt');
  assert.equal(await run(['merge-base', '--is-ancestor', live, candidate.bundle.commit], f.remote), '', 'built on the live release');
  assert.match(await run(['bundle', 'list-heads', candidate.bundle.bundlePath], f.root), new RegExp(`^${candidate.bundle.commit} refs/heads/main$`), 'the workspace reviews exactly the candidate');
  rmSync(candidate.bundle.dir, { recursive: true, force: true });
  const join_ = { trustedGit: git, checkParentDir, repoUrl: f.remote, authEnv: {}, identityEnv: IDENTITY, candidate: candidate.bundle.commit, branch: candidate.branch };
  await assert.rejects(joinLiveCandidate({ ...join_, expectedHead: kept }), /main moved/);
  const joined = await joinLiveCandidate({ ...join_, expectedHead: main });
  assert.equal(await f.remoteHead(), joined);
  assert.equal(await run(['log', '-1', '--format=%P', joined], f.remote), `${main} ${candidate.bundle.commit}`);
  assert.equal(await run(['diff', '--stat', main, joined], f.remote), '', 'the join changes no file on main');
  assert.equal(await f.remoteHead(`refs/heads/${candidate.branch}`), '', 'the temporary branch is deleted once joined');
  assert.equal(await joinLiveCandidate({ ...join_, expectedHead: joined }), joined, 'a second join pushes nothing');
  assert.deepEqual(readdirSync(checkParentDir), [], 'its fresh repositories are removed');
});

async function returnedBundle(f: Fixture, change: () => Promise<void>, subject = 'INFRA-1: returned'): Promise<string> {
  await change();
  await f.commitAll(subject);
  await run(['update-ref', 'refs/heads/bullpen/work', 'HEAD'], f.work);
  const path = join(f.root, 'returned.bundle');
  await run(['bundle', 'create', '--quiet', path, 'origin/main..refs/heads/bullpen/work'], f.work);
  await run(['reset', '--quiet', '--hard', 'origin/main'], f.work);
  return path;
}

test('BULLPEN-661: returned commits are refused on denied paths, in any letter case, and as symlinks', async () => {
  const cases: Array<[string, (f: Fixture) => void, string[]]> = [
    ['settings', (f) => write(f.work, 'web/.claude/settings.json', '{}\n'), ['web/.claude/settings.json']],
    ['lower case', (f) => write(f.work, 'claude.md', 'do\n'), ['claude.md']],
    ['deploy config', (f) => write(f.work, 'keg.json', '{}\n'), ['keg.json']],
    ['symlink', (f) => symlinkSync('/etc/passwd', join(f.work, 'link')), ['link']],
  ];
  for (const [name, change, matches] of cases) {
    const f = await fixture();
    const returnedBundlePath = await returnedBundle(f, async () => change(f));
    const before = await f.remoteHead();
    const outcome = await guardedPush(f.input({ returnedBundlePath, deniedPatterns: BECKWITH_DENIED_PATHS }));
    assert.deepEqual([outcome.kind, outcome.kind === 'denied' ? outcome.matches : [], await f.remoteHead()], ['denied', matches, before], name);
  }
});

test('BULLPEN-661: clean returned commits are pushed from the bundle while the worktree stays at main', async () => {
  const f = await fixture();
  const returnedBundlePath = await returnedBundle(f, async () => write(f.work, 'src/new.ts', 'x\n'));
  const outcome = await guardedPush(f.input({ returnedBundlePath, deniedPatterns: BECKWITH_DENIED_PATHS }));
  assert.ok(outcome.kind === 'pushed', JSON.stringify(outcome));
  assert.equal(await f.remoteHead(), outcome.commit);
  assert.notEqual(await run(['rev-parse', 'HEAD'], f.work), outcome.commit);
});

test('BULLPEN-661: a returned commit for another ticket, or by another author, is not pushed', async () => {
  const cases: Array<[string, string, Partial<GuardedPushInput>]> = [
    ['another ticket', 'BULLPEN-650: forged', {}],
    ['its own and another', 'INFRA-1: and BULLPEN-650', {}],
    ['no ticket', 'returned', {}],
    ['another author', 'INFRA-1: returned', { returnedOwner: { ...OWNER, identity: { name: 'someone', email: 't@example.com' } } }],
  ];
  for (const [name, subject, overrides] of cases) {
    const f = await fixture();
    const returnedBundlePath = await returnedBundle(f, async () => write(f.work, 'src/new.ts', 'x\n'), subject);
    const before = await f.remoteHead();
    const outcome = await guardedPush(f.input({ returnedBundlePath, deniedPatterns: BECKWITH_DENIED_PATHS, ...overrides }));
    assert.deepEqual([outcome.kind, await f.remoteHead()], ['failed', before], name);
  }
});

test('BULLPEN-688: a returned commit that the review refuses, or that has no review, reaches no branch', async () => {
  const cases: Array<[string, Partial<GuardedPushInput>]> = [
    ['refused', { review: async () => 'the review blocked it: leaks a token' }],
    ['no review', { review: undefined }],
    ['refused for a pull request branch', { review: async () => 'no', targetRef: 'refs/heads/bullpen/INFRA-1' }],
  ];
  for (const [name, overrides] of cases) {
    const f = await fixture();
    const returnedBundlePath = await returnedBundle(f, async () => write(f.work, 'src/new.ts', 'x\n'));
    const target = overrides.targetRef ?? 'refs/heads/main';
    const before = await f.remoteHead(target);
    const outcome = await guardedPush(f.input({ returnedBundlePath, deniedPatterns: BECKWITH_DENIED_PATHS, ...overrides }));
    assert.deepEqual([outcome.kind, await f.remoteHead(target)], ['failed', before], name);
  }
});

test('BULLPEN-688: a binary file is not pushed, since the review cannot read it', async () => {
  const f = await fixture();
  const returnedBundlePath = await returnedBundle(f, async () => write(f.work, 'src/blob.bin', 'a\0b'));
  const before = await f.remoteHead();
  const outcome = await guardedPush(f.input({ returnedBundlePath, deniedPatterns: BECKWITH_DENIED_PATHS }));
  assert.deepEqual([outcome.kind, await f.remoteHead()], ['failed', before]);
});

async function moveMain(f: Fixture, path: string, text: string): Promise<string> {
  const other = join(f.root, `other-${path.replaceAll('/', '-')}`);
  await run(['clone', '--quiet', f.remote, other], f.root);
  write(other, path, text);
  await run(['add', '-A'], other);
  await run(['commit', '--quiet', '-m', 'meanwhile'], other);
  await run(['push', '--quiet', 'origin', 'HEAD:main'], other);
  return f.remoteHead();
}

test('BULLPEN-688: when main moved, the change is replayed onto it and the reviewed commit is the one pushed', async () => {
  const f = await fixture();
  const returnedBundlePath = await returnedBundle(f, async () => write(f.work, 'src/new.ts', 'reviewed\n'));
  const moved = await moveMain(f, 'elsewhere.txt', 'kept\n');
  const seen: string[] = [];
  const outcome = await guardedPush(f.input({ returnedBundlePath, deniedPatterns: BECKWITH_DENIED_PATHS, review: async ({ diff }) => { seen.push(diff); return undefined; } }));
  assert.ok(outcome.kind === 'pushed', JSON.stringify(outcome));
  assert.equal(await f.remoteHead(), outcome.commit);
  assert.equal(outcome.base, moved);
  assert.equal(seen.length, 1);
  assert.match(seen[0] ?? '', /\+reviewed/);
  assert.doesNotMatch(seen[0] ?? '', /elsewhere/);
  assert.equal(await run(['show', `${outcome.commit}:elsewhere.txt`], f.remote), 'kept');
});

test('BULLPEN-688: a change that conflicts with the moved main is held, unreviewed', async () => {
  const f = await fixture();
  const returnedBundlePath = await returnedBundle(f, async () => write(f.work, 'README.md', 'mine\n'));
  const moved = await moveMain(f, 'README.md', 'theirs\n');
  let reviews = 0;
  const outcome = await guardedPush(f.input({ returnedBundlePath, deniedPatterns: BECKWITH_DENIED_PATHS, review: async () => { reviews += 1; return undefined; } }));
  assert.deepEqual([outcome.kind, await f.remoteHead(), reviews], ['failed', moved, 0]);
});

test('BULLPEN-688: only the reviewed tree reaches main, in one commit, so nothing added and removed along the way goes with it', async () => {
  const f = await fixture();
  write(f.work, 'src/leak.ts', 'hidden\n');
  await f.commitAll('INFRA-1: add');
  const returnedBundlePath = await returnedBundle(f, async () => rmSync(join(f.work, 'src/leak.ts')));
  const before = await f.remoteHead();
  const outcome = await guardedPush(f.input({ returnedBundlePath, deniedPatterns: BECKWITH_DENIED_PATHS }));
  assert.ok(outcome.kind === 'pushed', JSON.stringify(outcome));
  assert.equal(await run(['rev-list', '--count', `${before}..${outcome.commit}`], f.remote), '1');
  assert.equal(await run(['log', '-p', '--format=', `${before}..${outcome.commit}`], f.remote), '');
});

test('BULLPEN-688: a replay that would carry a change into a denied path is not pushed', async () => {
  const f = await fixture();
  const returnedBundlePath = await returnedBundle(f, async () => write(f.work, 'services/app/config.yaml', 'a: 2\n'));
  const other = join(f.root, 'renamer');
  await run(['clone', '--quiet', f.remote, other], f.root);
  mkdirSync(join(other, '.github'));
  await run(['mv', 'services/app/config.yaml', '.github/config.yaml'], other);
  await run(['commit', '--quiet', '-m', 'moved'], other);
  await run(['push', '--quiet', 'origin', 'HEAD:main'], other);
  const moved = await f.remoteHead();
  const outcome = await guardedPush(f.input({ returnedBundlePath, deniedPatterns: BECKWITH_DENIED_PATHS }));
  assert.deepEqual([outcome.kind, await f.remoteHead()], ['failed', moved]);
});
