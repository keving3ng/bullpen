import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deleteRemoteBranch } from './delete-branch.js';
import { createGitRunner } from './git.js';

const IDENTITY = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid'];

test('BULLPEN-212: a branch is deleted only while it points at the checked commit, and main never', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-delete-'));
  try {
    const remote = join(root, 'remote.git');
    const checkParentDir = join(root, 'checks');
    mkdirSync(checkParentDir);
    const git = (...args: string[]): string => execFileSync('git', args, { encoding: 'utf8' }).trim();
    git('init', '--quiet', '--bare', '--initial-branch=main', remote);
    const tree = git('-C', remote, 'hash-object', '-w', '-t', 'tree', '/dev/null');
    const checked = git('-C', remote, ...IDENTITY, 'commit-tree', tree, '-m', 'one');
    const pushedLater = git('-C', remote, ...IDENTITY, 'commit-tree', tree, '-p', checked, '-m', 'two');
    for (const [branch, sha] of [['main', checked], ['fix/old', checked], ['fix/moved', pushedLater]] as const) git('-C', remote, 'update-ref', `refs/heads/${branch}`, sha);
    const remove = (branch: string): Promise<void> => deleteRemoteBranch({ trustedGit: createGitRunner(), checkParentDir, repoUrl: remote, authEnv: {}, branch, sha: checked });

    await remove('fix/old');
    await assert.rejects(remove('fix/moved'), /git delete of the branch failed/);
    await assert.rejects(remove('main'), /refusing to delete main/);
    assert.deepEqual(git('-C', remote, 'for-each-ref', '--format=%(refname:short)').split('\n'), ['fix/moved', 'main']);
    assert.deepEqual(readdirSync(checkParentDir), [], 'nothing is left behind');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
