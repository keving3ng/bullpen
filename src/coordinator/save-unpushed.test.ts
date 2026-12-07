import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGitRunner } from './git.js';
import { branchName, removeWorktree, saveUnpushedBranch, savedBranchFor } from './worktree.js';

/** BULLPEN-73: unpushed work survives every self-check fix (real git repos in a temp dir). */

const git = createGitRunner();
const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };

async function run(args: string[], cwd: string): Promise<string> {
  const result = await git(args, cwd, IDENTITY);
  assert.equal(result.code, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

/** A bare remote with main, a clone (as Bullpen's repos/<project>) and a run worktree on the ticket branch. */
async function fixture(): Promise<{ clone: string; worktree: string; commit: (name: string) => Promise<string> }> {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-save-'));
  const remote = join(root, 'remote.git');
  const clone = join(root, 'clone');
  const worktree = join(root, 'vivi--VIVI-9', 'vivi');
  await run(['init', '--quiet', '--bare', '--initial-branch=main', remote], root);
  await run(['init', '--quiet', '--initial-branch=main', clone], root);
  writeFileSync(join(clone, 'README.md'), 'readme\n');
  await run(['add', '-A'], clone);
  await run(['commit', '--quiet', '-m', 'seed'], clone);
  await run(['remote', 'add', 'origin', remote], clone);
  await run(['push', '--quiet', 'origin', 'main'], clone);
  await run(['fetch', '--quiet', 'origin'], clone);
  mkdirSync(join(root, 'vivi--VIVI-9'));
  await run(['worktree', 'add', '--quiet', '-B', branchName('VIVI-9'), worktree, 'origin/main'], clone);
  return {
    clone,
    worktree,
    commit: async (name) => {
      writeFileSync(join(worktree, name), `${name}\n`);
      await run(['add', '-A'], worktree);
      await run(['commit', '--quiet', '-m', name], worktree);
      return run(['rev-parse', 'HEAD'], worktree);
    },
  };
}

test('unpushed commits are kept on bullpen-saved/<ticket>-<run> and survive the worktree removal', async () => {
  const f = await fixture();
  const head = await f.commit('work.txt');
  const outcome = await saveUnpushedBranch(git, f.clone, 'VIVI-9', 'run12345abcdef');
  assert.deepEqual(outcome, { kind: 'saved', branch: savedBranchFor('VIVI-9', 'run12345abcdef'), commits: 1 });
  await removeWorktree(git, f.clone, f.worktree, 'VIVI-9', async () => undefined);
  assert.equal(await run(['rev-parse', 'bullpen-saved/VIVI-9-run12345'], f.clone), head);
  assert.equal((await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branchName('VIVI-9')}`], f.clone)).code, 1, 'the ticket branch itself is gone');
});

test('a branch whose commits are all pushed saves nothing', async () => {
  const f = await fixture();
  await f.commit('done.txt');
  await run(['push', '--quiet', 'origin', 'HEAD:main'], f.worktree);
  assert.deepEqual(await saveUnpushedBranch(git, f.clone, 'VIVI-9', 'run1'), { kind: 'none' });
  assert.deepEqual(await saveUnpushedBranch(git, f.clone, 'VIVI-10', 'run1'), { kind: 'none' }, 'no such branch');
  assert.deepEqual(await saveUnpushedBranch(git, join(f.clone, 'missing'), 'VIVI-9', 'run1'), { kind: 'none' }, 'no clone');
});

test('a failing count is reported as failed, so the caller keeps the worktree', async () => {
  const failing = async (args: string[]) => (args[0] === 'rev-list' ? { code: 128, stdout: '', stderr: 'fatal: bad object' } : { code: 0, stdout: '', stderr: '' });
  const f = await fixture();
  const outcome = await saveUnpushedBranch(failing, f.clone, 'VIVI-9', 'run1');
  assert.equal(outcome.kind, 'failed');
});
