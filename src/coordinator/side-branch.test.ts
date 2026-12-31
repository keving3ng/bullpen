import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { INFRA_DENIED_PATHS } from '../infra-branches.js';
import { createGitRunner } from './git.js';
import { guardedPush } from './guarded-push.js';
import type { GuardedPushInput, GuardedPushOutcome } from './guarded-push.js';
import { unsafeReturnedChanges } from './side-branch.js';
import { mayRunOnSideBranch } from './workflow-triggers.js';
import type { GitRunner } from './worktree.js';

const git = createGitRunner();
const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const SIDE_REF = 'refs/heads/bullpen/INFRA-1';
const DEPLOY_WORKFLOW = `# Deploys Jonas
name: Deploy

on:
  push:
    branches: [main]
    paths:
      - "services/caddy/**"
      - "services/keg-config/catalog.json"   # routes
  workflow_dispatch:

jobs:
  deploy:
    runs-on: [self-hosted, jonas]
`;
const EVERY_PUSH_WORKFLOW = 'on:\n  push:\njobs: {}\n';
const PULL_REQUEST_WORKFLOW = 'on:\n  pull_request:\njobs: {}\n';

async function run(args: string[], cwd: string): Promise<string> {
  const result = await git(args, cwd, IDENTITY);
  assert.equal(result.code, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

async function commitAll(repo: string, message: string): Promise<string> {
  await run(['add', '-A'], repo);
  await run(['commit', '--quiet', '--allow-empty', '-m', message], repo);
  return run(['rev-parse', 'HEAD'], repo);
}

async function fixture(extra: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-side-'));
  const remote = join(root, 'remote.git');
  const work = join(root, 'work');
  const checkParentDir = join(root, 'check');
  mkdirSync(checkParentDir);
  await run(['init', '--quiet', '--bare', '--initial-branch=main', remote], root);
  await run(['init', '--quiet', '--initial-branch=main', work], root);
  for (const [path, text] of Object.entries({ '.github/workflows/deploy.yml': DEPLOY_WORKFLOW, 'services/app/config.yaml': 'a: 1\n', ...extra })) write(work, path, text);
  symlinkSync('app', join(work, 'services/link'));
  await commitAll(work, 'seed');
  await run(['remote', 'add', 'origin', remote], work);
  await run(['push', '--quiet', 'origin', 'HEAD:main'], work);
  const calls: Array<{ args: string[]; env: Record<string, string> | undefined }> = [];
  const trustedGit: GitRunner = (args, cwd, env) => {
    calls.push({ args, env });
    return git(args, cwd, env);
  };
  const tokenReads: number[] = [];
  const push = (overrides: Partial<GuardedPushInput> = {}): Promise<GuardedPushOutcome> => guardedPush({
    coordGit: git,
    trustedGit,
    worktreeDir: work,
    bundlePath: join(root, 'run.bundle'),
    checkParentDir,
    repoUrl: remote,
    authEnv: { BULLPEN_TEST_TOKEN: 'read' },
    targetRef: SIDE_REF,
    deniedPatterns: ['.github/**'],
    sideBranch: { pushAuthEnv: async () => { tokenReads.push(1); return { BULLPEN_TEST_TOKEN: 'write' }; }, lastPushed: undefined },
    confirmClaim: async () => 'held',
    ...overrides,
  });
  const remoteRefs = async (): Promise<string> => run(['for-each-ref', '--format=%(refname) %(objectname)'], remote);
  const sideBranch = (lastPushed: string | undefined): GuardedPushInput['sideBranch'] => ({ pushAuthEnv: async () => ({ BULLPEN_TEST_TOKEN: 'write' }), lastPushed });
  return { root, work, push, remoteRefs, calls, tokenReads, sideBranch };
}

test('BULLPEN infra path: only the ticket\'s side branch is pushed, with the push token used for the push alone; main stays', async () => {
  const f = await fixture();
  const main = await run(['rev-parse', 'HEAD'], f.work);
  write(f.work, 'services/app/config.yaml', 'a: 2\n');
  const commit = await commitAll(f.work, 'change');
  assert.equal((await f.push()).kind, 'pushed');
  assert.equal(await f.remoteRefs(), `${SIDE_REF} ${commit}\nrefs/heads/main ${main}`);
  const writers = f.calls.filter((call) => call.env?.['BULLPEN_TEST_TOKEN'] === 'write');
  assert.equal(writers.length, 1);
  assert.ok(writers[0]?.args.includes(`${commit}:${SIDE_REF}`), 'the refspec is built by Bullpen');
});

test('BULLPEN infra path: a target that is not a bullpen/<ticket> branch is never pushed, main included', async () => {
  const f = await fixture();
  write(f.work, 'services/app/config.yaml', 'a: 2\n');
  await commitAll(f.work, 'change');
  const before = await f.remoteRefs();
  for (const targetRef of ['refs/heads/main', 'refs/heads/release', 'refs/heads/bullpen/INFRA-1/../../main', 'refs/tags/bullpen/INFRA-1', 'refs/heads/bullpen/main']) {
    assert.equal((await f.push({ targetRef })).kind, 'failed', targetRef);
  }
  assert.equal(await f.remoteRefs(), before);
  assert.equal(f.tokenReads.length, 0);
});

async function theirCommit(work: string): Promise<string> {
  await run(['checkout', '--quiet', '-b', 'theirs'], work);
  write(work, 'services/app/theirs.yaml', 'b: 1\n');
  const theirs = await commitAll(work, 'their own commit');
  await run(['push', '--quiet', 'origin', `HEAD:${SIDE_REF}`], work);
  await run(['checkout', '--quiet', 'main'], work);
  return theirs;
}

test('BULLPEN infra path M2: a side branch holding a commit Bullpen did not push is never overwritten', async () => {
  const f = await fixture();
  write(f.work, 'services/app/config.yaml', 'a: 2\n');
  const ours = await commitAll(f.work, 'change');
  assert.equal((await f.push()).kind, 'pushed');
  const theirs = await theirCommit(f.work);
  write(f.work, 'services/app/config.yaml', 'a: 3\n');
  await commitAll(f.work, 'next run');
  for (const lastPushed of [undefined, ours]) {
    const outcome = await f.push({ sideBranch: f.sideBranch(lastPushed) });
    assert.ok(outcome.kind === 'failed' && outcome.message.includes(theirs), JSON.stringify(outcome));
  }
  assert.ok((await f.remoteRefs()).includes(`${SIDE_REF} ${theirs}`));
});

test('BULLPEN infra path M2: Bullpen replaces its own last push, repeats a push, and recreates a deleted branch', async () => {
  const f = await fixture();
  write(f.work, 'services/app/config.yaml', 'a: 2\n');
  const first = await commitAll(f.work, 'change');
  assert.equal((await f.push()).kind, 'pushed');
  assert.equal((await f.push()).kind, 'pushed');
  await run(['commit', '--quiet', '--amend', '-m', 'rewritten'], f.work);
  const second = await run(['rev-parse', 'HEAD'], f.work);
  assert.equal((await f.push({ sideBranch: f.sideBranch(first) })).kind, 'pushed');
  assert.ok((await f.remoteRefs()).includes(`${SIDE_REF} ${second}`));
  await run(['push', '--quiet', 'origin', `:${SIDE_REF}`], f.work);
  assert.equal((await f.push({ sideBranch: f.sideBranch(first) })).kind, 'pushed');
});

test('BULLPEN infra path M2: a branch that moves between the look and the push is left alone by the lease', async () => {
  const f = await fixture();
  write(f.work, 'services/app/config.yaml', 'a: 2\n');
  await commitAll(f.work, 'change');
  let theirs = '';
  const outcome = await f.push({ confirmClaim: async () => { theirs = await theirCommit(f.work); return 'held'; } });
  assert.equal(outcome.kind, 'failed', JSON.stringify(outcome));
  assert.ok((await f.remoteRefs()).includes(`${SIDE_REF} ${theirs}`));
});

test('BULLPEN L1: a bundle path holding a gitfile is refused, not followed', async () => {
  const f = await fixture();
  write(f.work, 'services/app/config.yaml', 'a: 2\n');
  await commitAll(f.work, 'change');
  const bundlePath = join(f.root, 'gitfile');
  const swapped: GitRunner = async (args) => {
    writeFileSync(bundlePath, `gitdir: ${join(f.work, '.git')}\n`);
    return { code: 0, stdout: '', stderr: args.join(' ') };
  };
  const outcome = await f.push({ coordGit: swapped, bundlePath });
  assert.ok(outcome.kind === 'failed' && outcome.message.includes('not a git bundle'), JSON.stringify(outcome));
});

async function stage(work: string, path: string): Promise<void> {
  write(work, 'services/blob', 'x\n');
  const blob = await run(['hash-object', '-w', 'services/blob'], work);
  rmSync(join(work, 'services/blob'));
  await run(['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], work);
  await run(['update-index', '--skip-worktree', path], work);
}

const AGENT_PATHS = [
  '.claude/settings.json', 'services/app/.claude/hooks/start.sh', '.Claude/settings.json', '.cursor/rules/a.mdc', 'services/.CURSOR/mcp.json',
  'GEMINI.md', 'services/app/gemini.md', 'services/app/claude.md', 'services/app/Agents.md', 'CLAUDE.local.md', '.mcp.json', 'services/app/.MCP.json',
  '.codex/config.toml', 'services/.gemini/settings.json', 'AGENTS.override.md', '.cursorrules', 'services/app/.windsurfrules',
  'services/app/copilot-instructions.md', '.vscode/tasks.json', '.gitattributes', 'services/app/AGENT\u017f.md', 'services/app/caf\u00e9.yaml',
];

test('BULLPEN infra path: agent instruction and hook files are refused at any depth and in any case', async () => {
  const f = await fixture();
  const before = await f.remoteRefs();
  for (const path of AGENT_PATHS) await stage(f.work, path);
  await run(['commit', '--quiet', '-m', 'hostile'], f.work);
  const outcome = await f.push({ deniedPatterns: [] });
  assert.ok(outcome.kind === 'denied', JSON.stringify(outcome));
  assert.deepEqual([...outcome.matches].sort(), [...AGENT_PATHS].sort());
  assert.equal(await f.remoteRefs(), before);
});

test('BULLPEN infra path: the ordinary dot files jonas-config uses can still change', async () => {
  const f = await fixture();
  for (const path of ['.gitignore', '.env.example', 'services/app/.dockerignore']) write(f.work, path, 'x\n');
  await commitAll(f.work, 'ordinary');
  assert.equal((await f.push()).kind, 'pushed');
});

test('BULLPEN infra path: the denied list matches in any case on a side branch', async () => {
  const f = await fixture();
  await stage(f.work, 'Services/OpenBao/policy.hcl');
  await run(['commit', '--quiet', '-m', 'hostile'], f.work);
  const outcome = await f.push({ deniedPatterns: ['services/openbao/**'] });
  assert.equal(outcome.kind, 'denied', JSON.stringify(outcome));
});

const REFUSED_CHANGES: Array<[string, (work: string) => Promise<void> | void, string]> = [
  ['a new workflow', (work) => write(work, '.github/workflows/evil.yml', EVERY_PUSH_WORKFLOW), '.github/workflows/evil.yml'],
  ['a .github path in another case', (work) => stage(work, '.GitHub/dependabot.yml'), '.GitHub/dependabot.yml'],
  ['a new symlink', (work) => symlinkSync('/etc/passwd', join(work, 'services/leak')), 'services/leak'],
  ['a removed symlink', (work) => rmSync(join(work, 'services/link')), 'services/link'],
  ['a submodule', async (work) => { await run(['update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},vendored`], work); mkdirSync(join(work, 'vendored')); }, 'vendored'],
];

for (const [name, change, path] of REFUSED_CHANGES) {
  test(`BULLPEN infra path: ${name} is refused before the push token is read, even with no denied patterns`, async () => {
    const f = await fixture();
    const before = await f.remoteRefs();
    await change(f.work);
    await commitAll(f.work, 'hostile');
    const outcome = await f.push({ deniedPatterns: [] });
    assert.ok(outcome.kind === 'denied' && outcome.matches.includes(path), JSON.stringify(outcome));
    assert.equal(await f.remoteRefs(), before);
    assert.equal(f.tokenReads.length, 0);
  });
}

test('BULLPEN infra path: a commit based on an old main whose workflow runs on every push is refused though its diff is harmless', async () => {
  const f = await fixture({ '.github/workflows/test.yml': EVERY_PUSH_WORKFLOW });
  const old = await run(['rev-parse', 'HEAD'], f.work);
  rmSync(join(f.work, '.github/workflows/test.yml'));
  await commitAll(f.work, 'drop the test workflow');
  await run(['push', '--quiet', 'origin', 'HEAD:main'], f.work);
  await run(['checkout', '--quiet', old], f.work);
  write(f.work, 'services/app/config.yaml', 'a: 2\n');
  await commitAll(f.work, 'harmless change on old main');
  const before = await f.remoteRefs();
  const outcome = await f.push();
  assert.ok(outcome.kind === 'failed' && outcome.message.includes('.github/workflows/test.yml'), JSON.stringify(outcome));
  assert.equal(await f.remoteRefs(), before);
});

test('BULLPEN infra path: a live workflow added to main after the run started stops the push', async () => {
  const f = await fixture();
  const old = await run(['rev-parse', 'HEAD'], f.work);
  write(f.work, '.github/workflows/test.yml', PULL_REQUEST_WORKFLOW);
  await commitAll(f.work, 'add a pull request workflow');
  await run(['push', '--quiet', 'origin', 'HEAD:main'], f.work);
  await run(['checkout', '--quiet', old], f.work);
  write(f.work, 'services/app/config.yaml', 'a: 2\n');
  await commitAll(f.work, 'harmless change on old main');
  const outcome = await f.push();
  assert.ok(outcome.kind === 'failed' && outcome.message.includes('.github/workflows/test.yml'), JSON.stringify(outcome));
});

test('BULLPEN infra path: a main workflow that runs on pull requests stops every side push, and so does an empty run', async () => {
  const withPullRequest = await fixture({ '.github/workflows/test.yml': PULL_REQUEST_WORKFLOW });
  write(withPullRequest.work, 'services/app/config.yaml', 'a: 2\n');
  await commitAll(withPullRequest.work, 'change');
  assert.equal((await withPullRequest.push()).kind, 'failed');
  const empty = await fixture();
  const outcome = await empty.push();
  assert.ok(outcome.kind === 'failed' && outcome.message.includes('no change'), JSON.stringify(outcome));
  assert.equal(empty.tokenReads.length + withPullRequest.tokenReads.length, 0);
});

test('BULLPEN infra path: only workflows that cannot start on a side branch push or pull request pass', () => {
  const inert = [
    DEPLOY_WORKFLOW,
    'on: workflow_dispatch\n',
    'on: [workflow_dispatch, schedule]\n',
    'on:\n  schedule:\n    - cron: "0 1 * * *"\n',
    '"on":\n  push:\n    branches:\n    - \'main\'\n',
  ];
  const live = [
    EVERY_PUSH_WORKFLOW,
    PULL_REQUEST_WORKFLOW,
    'on: push\n',
    'on: [push]\n',
    'on:\n  - push\n',
    'on:\n  create:\n',
    'on:\n  pull_request_target:\n    branches: [main]\n',
    'on:\n  push:\n    paths:\n      - "services/**"\n',
    'on:\n  push:\n    branches: [main, "bullpen/**"]\n',
    'on:\n  push:\n    branches: ["**"]\n',
    'on:\n  push:\n    branches-ignore: [main]\n',
    'on:\n  push:\n    branches: [main]\n  push:\n',
    'on:\n  push: {}\n',
    'on: &a\n  workflow_dispatch:\n',
    'on: workflow_dispatch\non: push\n',
    '{on: push}\n',
    'jobs: {}\n',
  ];
  for (const source of inert) assert.equal(mayRunOnSideBranch(source), false, source);
  for (const source of live) assert.equal(mayRunOnSideBranch(source), true, source);
});

test('BULLPEN L2: host scripts, setup and keg-config code are refused on a jonas-config side branch', async () => {
  const f = await fixture();
  const denied = [
    'setup/install.txt', 'scripts/backup', 'Scripts/nightly/run.yaml', 'services/keg-config/keg_config/core.py', 'services/keg-config/keg_config/policy.json',
    'services/keg-config/github-token-setup.py', 'services/keg-config/tests/test_core.py', 'services/keg-config/install-watcher.sh',
    'services/keg-config/Dockerfile', 'services/keg-config/compose.yaml', 'services/keg-config/bullpen-protected.txt',
  ];
  for (const path of denied) await stage(f.work, path);
  await stage(f.work, 'services/keg-config/README.md');
  await run(['commit', '--quiet', '-m', 'hostile'], f.work);
  const outcome = await f.push({ deniedPatterns: INFRA_DENIED_PATHS });
  assert.ok(outcome.kind === 'denied', JSON.stringify(outcome));
  assert.deepEqual([...outcome.matches].sort(), [...denied].sort());
});

const NEWLY_FORBIDDEN = [
  ['services/openbao/policies/agent-bullpen.hcl', 'services/openbao/policies/svc-bullpen.hcl'], ['services/openbao/Dockerfile'],
  ['services/github-runners/controller/policy.py'], ['services/agent-launcher/compose.yaml'], ['services/keg-config/catalog.json'],
  ['services/manifest.yml'], ['services/caddy/Caddyfile'], ['services/verdaccio/config.yaml'],
];

for (const forbidden of NEWLY_FORBIDDEN) {
  test(`BULLPEN-779: ${forbidden.join(' and ')} refused alone and mixed with an allowed path, which is pushed on its own`, async () => {
    const f = await fixture();
    const seed = await run(['rev-parse', 'HEAD'], f.work);
    const before = await f.remoteRefs();
    const push = (): Promise<GuardedPushOutcome> => f.push({ deniedPatterns: INFRA_DENIED_PATHS });
    for (const path of forbidden) write(f.work, path, 'x\n');
    for (const extra of [[], ['docs/x.md']]) {
      for (const path of extra) write(f.work, path, 'x\n');
      await run(['reset', '--quiet', '--soft', seed], f.work);
      await commitAll(f.work, 'forbidden');
      const outcome = await push();
      assert.ok(outcome.kind === 'denied', JSON.stringify(outcome));
      assert.deepEqual([[...outcome.matches].sort(), [...outcome.paths].sort()], [[...forbidden].sort(), [...extra, ...forbidden].sort()]);
    }
    assert.equal(await f.remoteRefs(), before);
    assert.equal(f.tokenReads.length, 0);
    await run(['reset', '--quiet', '--hard', seed], f.work);
    write(f.work, 'docs/x.md', 'x\n');
    const commit = await commitAll(f.work, 'docs only');
    assert.equal((await push()).kind, 'pushed');
    assert.ok((await f.remoteRefs()).includes(`${SIDE_REF} ${commit}`));
  });
}

test('BULLPEN-661: a beckwith commit may not add files that run or instruct', () => {
  const change = (path: string): { path: string; oldMode: string; newMode: string } => ({ path, oldMode: '000000', newMode: '100644' });
  assert.deepEqual(unsafeReturnedChanges(['.npmrc', '.husky/pre-commit', 'src/app.ts', '.gitignore'].map(change), []), ['.npmrc', '.husky/pre-commit']);
});
