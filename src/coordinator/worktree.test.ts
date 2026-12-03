import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { addToolWorktree, ensureToolRepo, prepareWorktree, removeToolWorktree, removeWorktree } from './worktree.js';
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

test('prepareWorktree clones when the repo is missing, then fetches and adds the branch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-wt-'));
  const repoDir = join(root, 'overpour');
  const worktreeDir = join(root, 'overpour--POUR-7');
  const calls: GitCall[] = [];
  await prepareWorktree(recordingGit(calls), repoDir, worktreeDir, 'POUR-7', URL, { GITHUB_TOKEN: 'tok-value-123' });
  for (const call of calls) assert.equal(call.env?.['GITHUB_TOKEN'], 'tok-value-123');
  assert.deepEqual(
    calls.map((c) => c.args),
    [
      ['clone', URL, repoDir],
      ['fetch', 'origin'],
      ['worktree', 'prune'],
      ['worktree', 'add', '-B', 'bullpen/POUR-7', worktreeDir, 'origin/main'],
    ],
  );
  assert.equal(calls[0]?.cwd, root);
  assert.equal(calls[1]?.cwd, repoDir);
});

test('prepareWorktree creates a missing repos directory before cloning', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-wt-'));
  const repoDir = join(root, 'data', 'repos', 'overpour');
  const parents: boolean[] = [];
  const git: GitRunner = async (args, cwd) => {
    if (args[0] === 'clone') parents.push(existsSync(cwd));
    return { code: 0, stdout: '', stderr: '' };
  };
  await prepareWorktree(git, repoDir, join(root, 'data', 'repos', 'overpour--T'), 'T', URL);
  assert.deepEqual(parents, [true]);
  assert.equal(existsSync(dirname(repoDir)), true);
});

test('prepareWorktree skips clone when the repo exists', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-wt-'));
  const repoDir = join(root, 'overpour');
  mkdirSync(join(repoDir, '.git'), { recursive: true });
  const calls: GitCall[] = [];
  await prepareWorktree(recordingGit(calls), repoDir, join(root, 'overpour--T'), 'T', URL);
  assert.equal(calls[0]?.args[0], 'fetch');
});

test('prepareWorktree throws when git fails', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-wt-'));
  await assert.rejects(prepareWorktree(recordingGit([], 'fetch'), join(root, 'r'), join(root, 'r--T'), 'T', URL), /git fetch failed/);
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

test('ensureToolRepo clones when missing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-tool-'));
  const toolDir = join(root, 'repos', 'jonas-config');
  const calls: GitCall[] = [];
  await ensureToolRepo(recordingGit(calls), toolDir, URL, { GITHUB_TOKEN: 'tok-value-123' });
  assert.deepEqual(calls.map((c) => c.args), [['clone', URL, toolDir]]);
  assert.equal(calls[0]?.cwd, dirname(toolDir));
  assert.equal(calls[0]?.env?.['GITHUB_TOKEN'], 'tok-value-123');
  assert.ok(!calls[0]?.args.join(' ').includes('tok-value-123'));
});

test('ensureToolRepo only fetches when present (the shared clone is a cache, never reset)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-tool-'));
  const toolDir = join(root, 'jonas-config');
  mkdirSync(join(toolDir, '.git'), { recursive: true });
  const calls: GitCall[] = [];
  await ensureToolRepo(recordingGit(calls), toolDir, URL, { GITHUB_TOKEN: 'tok-value-123' });
  assert.deepEqual(calls.map((c) => c.args), [['fetch', 'origin']]);
  for (const call of calls) {
    assert.equal(call.cwd, toolDir);
    assert.ok(!call.args.join(' ').includes('tok-value-123'));
  }
});

test('ensureToolRepo throws when git fails', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-tool-'));
  await assert.rejects(ensureToolRepo(recordingGit([], 'clone'), join(root, 'jonas-config'), URL), /git clone failed/);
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
  await removeToolWorktree(recordingGit(calls, 'worktree'), cacheDir, '/x/jonas-config');
  assert.deepEqual(calls.map((c) => c.args), [['worktree', 'remove', '--force', '/x/jonas-config'], ['worktree', 'prune']]);
});
