import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { addToolWorktree, prepareWorktreeFromBundle, removeToolWorktree, removeWorktree, seedRepoFromBundle } from './worktree.js';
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
      ['config', 'remote.origin.url', URL],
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
  assert.deepEqual(calls.map((c) => c.args[0]), ['config', 'fetch']);
  assert.equal(calls[1]?.args[3], BUNDLE);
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
