import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { addToolWorktree, prepareWorktreeFromBundle, removeIgnoredPackages, removeToolWorktree, removeWorktree, seedRepoFromBundle } from './worktree.js';
import { rmSync } from 'node:fs';
import type { GitRunner } from './worktree.js';

interface GitCall {
  args: string[];
  cwd: string;
  env: Record<string, string> | undefined;
}

function recordingGit(calls: GitCall[], failOn?: string): GitRunner {
  return async (args, cwd, env) => {
    calls.push({ args, cwd, env });
    if (failOn !== undefined && args[0] === failOn) return { code: 1, stdout: '', stderr: 'boom' };
    return { code: 0, stdout: '', stderr: '' };
  };
}

const URL = 'https://github.com/keving3ng/overpour.git';

const BUNDLE = '/data/run/r1/main.bundle';

test('prepareWorktreeFromBundle inits a missing clone, names origin, fetches main from the bundle only, and adds the branch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-wt-'));
  const repoDir = join(root, 'overpour');
  const worktreeDir = join(root, 'overpour--POUR-7');
  const calls: GitCall[] = [];
  await prepareWorktreeFromBundle(recordingGit(calls), repoDir, worktreeDir, 'POUR-7', BUNDLE, URL, { GIT_AUTHOR_NAME: 'T' });
  assert.deepEqual(
    calls.map((c) => c.args),
    [
      ['init', '--quiet', repoDir],
      ['config', '--replace-all', 'remote.origin.url', URL],
      ['config', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
      ['fetch', '--quiet', '--no-tags', BUNDLE, '+refs/heads/main:refs/remotes/origin/main'],
      ['worktree', 'prune'],
      ['worktree', 'add', '-B', 'bullpen/POUR-7', worktreeDir, 'origin/main'],
    ],
  );
  assert.equal(calls[0]?.cwd, root);
  assert.ok(calls.slice(1).every((c) => c.cwd === repoDir));
  for (const call of calls) assert.equal(call.env?.['GITHUB_TOKEN'], undefined, 'no credential in a coordinator-writable clone');
});

test('prepareWorktreeFromBundle creates a missing repos directory before git init', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-wt-'));
  const repoDir = join(root, 'data', 'repos', 'overpour');
  const parents: boolean[] = [];
  const git: GitRunner = async (args, cwd) => {
    if (args[0] === 'init') parents.push(existsSync(cwd));
    return { code: 0, stdout: '', stderr: '' };
  };
  await prepareWorktreeFromBundle(git, repoDir, join(root, 'data', 'repos', 'overpour--T'), 'T', BUNDLE, URL);
  assert.deepEqual(parents, [true]);
  assert.equal(existsSync(dirname(repoDir)), true);
});

test('seedRepoFromBundle reuses an existing clone (no init) and never fetches from the network', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-wt-'));
  const repoDir = join(root, 'jonas-config');
  mkdirSync(join(repoDir, '.git'), { recursive: true });
  const calls: GitCall[] = [];
  await seedRepoFromBundle(recordingGit(calls), repoDir, BUNDLE, URL);
  assert.deepEqual(calls.map((c) => c.args[0]), ['config', 'config', 'fetch']);
  assert.equal(calls[2]?.args[3], BUNDLE);
  assert.ok(!calls.some((c) => c.args.includes('origin') && c.args[0] === 'fetch'), 'never fetches origin');
});

test('prepareWorktreeFromBundle throws when git fails', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-wt-'));
  await assert.rejects(prepareWorktreeFromBundle(recordingGit([], 'fetch'), join(root, 'r'), join(root, 'r--T'), 'T', BUNDLE, URL), /git fetch failed/);
});

test('removeWorktree removes the worktree and branch and deletes a leftover directory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-wt-'));
  const repoDir = join(root, 'overpour');
  const worktreeDir = join(root, 'overpour--T');
  mkdirSync(worktreeDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  const calls: GitCall[] = [];
  const removed: string[] = [];
  const removeTree = async (path: string): Promise<void> => {
    removed.push(path);
    rmSync(path, { recursive: true, force: true });
  };
  await removeWorktree(recordingGit(calls, 'worktree'), repoDir, worktreeDir, 'T', removeTree);
  assert.deepEqual(removed, [worktreeDir], 'leftover directory must go through the injected (coord) removeTree');
  assert.deepEqual(
    calls.map((c) => c.args),
    [
      ['worktree', 'remove', '--force', worktreeDir],
      ['branch', '-D', 'bullpen/T'],
    ],
  );
  assert.equal(existsSync(worktreeDir), false);
});

test('removeWorktree tolerates a missing repo', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-wt-'));
  const calls: GitCall[] = [];
  await removeWorktree(recordingGit(calls), join(root, 'nope'), join(root, 'nope--T'), 'T', async () => undefined);
  assert.equal(calls.length, 0);
});

test('addToolWorktree prunes, then adds a detached worktree at origin/main', async () => {
  const calls: GitCall[] = [];
  await addToolWorktree(recordingGit(calls), '/cache', '/run/jonas-config', { GITHUB_TOKEN: 'tok-value-123' });
  assert.deepEqual(calls.map((c) => c.args), [['worktree', 'prune'], ['worktree', 'add', '--detach', '/run/jonas-config', 'origin/main']]);
  for (const call of calls) assert.equal(call.cwd, '/cache');
});

test('removeToolWorktree is best-effort and skips a missing cache', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-tool-'));
  const missing: GitCall[] = [];
  await removeToolWorktree(recordingGit(missing), join(root, 'nope'), '/x/jonas-config');
  assert.equal(missing.length, 0);
  const cacheDir = join(root, 'jonas-config');
  mkdirSync(cacheDir, { recursive: true });
  const calls: GitCall[] = [];
  const worktreeDir = join(root, 'run-jonas-config');
  mkdirSync(worktreeDir);
  await removeToolWorktree(recordingGit(calls, 'worktree'), cacheDir, worktreeDir);
  assert.deepEqual(calls.map((c) => c.args), [['worktree', 'remove', '--force', worktreeDir], ['worktree', 'prune']]);
});

test('BULLPEN-133: removeToolWorktree does not try to remove a worktree that was never added', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-tool-'));
  mkdirSync(join(root, 'jonas-config'));
  const calls: GitCall[] = [];
  const failures = await removeToolWorktree(recordingGit(calls), join(root, 'jonas-config'), join(root, 'never-added'));
  assert.deepEqual(calls.map((c) => c.args), [['worktree', 'prune']]);
  assert.deepEqual(failures, []);
});

test('BULLPEN-548: a plain git fetch in a run\'s worktree updates origin/main', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-wt-'));
  const origin = join(root, 'origin');
  const bundle = join(root, 'main.bundle');
  const worktreeDir = join(root, 'overpour--POUR-7');
  const git: GitRunner = (args, cwd) => new Promise((resolve) => {
    execFile('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : 1, stdout, stderr });
    });
  });
  const run = async (args: string[], cwd: string): Promise<string> => {
    const result = await git(args, cwd);
    assert.equal(result.code, 0, result.stderr);
    return result.stdout.trim();
  };
  await run(['init', '--quiet', '--initial-branch=main', origin], root);
  await run(['commit', '--quiet', '--allow-empty', '-m', 'one'], origin);
  await run(['bundle', 'create', bundle, 'main'], origin);
  await prepareWorktreeFromBundle(git, join(root, 'overpour'), worktreeDir, 'POUR-7', bundle, origin);
  await run(['commit', '--quiet', '--allow-empty', '-m', 'two'], origin);
  await run(['fetch', '--quiet'], worktreeDir);
  assert.equal(await run(['rev-parse', 'origin/main'], worktreeDir), await run(['rev-parse', 'main'], origin));
  await run(['remote', 'set-branches', '--add', 'origin', 'release'], join(root, 'overpour'));
  await prepareWorktreeFromBundle(git, join(root, 'overpour'), join(root, 'overpour--POUR-8'), 'POUR-8', bundle, origin);
});

test('BULLPEN-699: only ignored packages are removed from a kept work folder', async () => {
  const worktreeDir = mkdtempSync(join(tmpdir(), 'bullpen-pkg-'));
  const git: GitRunner = (args, cwd) => new Promise((resolve) => {
    execFile('git', args, { cwd, encoding: 'utf8' }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : 1, stdout, stderr }));
  });
  await git(['init', '--quiet'], worktreeDir);
  writeFileSync(join(worktreeDir, '.gitignore'), 'node_modules\n*.db\n');
  for (const file of ['node_modules/a/index.js', 'web/node_modules/b/index.js', 'web/unsaved.ts', 'state.db']) {
    mkdirSync(dirname(join(worktreeDir, file)), { recursive: true });
    writeFileSync(join(worktreeDir, file), 'x');
  }
  const removed: string[] = [];
  await removeIgnoredPackages(git, worktreeDir, async (path) => {
    removed.push(path);
  });
  assert.deepEqual(removed.sort(), [join(worktreeDir, 'node_modules'), join(worktreeDir, 'web', 'node_modules')]);
});
