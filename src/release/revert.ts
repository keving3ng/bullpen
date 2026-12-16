/**
 * BULLPEN-201: holds one ticket's change out of a release. When the release reviewer pins its block on some tickets,
 * Bullpen reverts their commits on main so the rest ship; the next release reviews the whole of main again.
 *
 * Like guarded-push.ts, every step is Bullpen's own git in a fresh repository it owns (no coordinator can write it):
 * main is fetched straight from the repo URL and must still be the head the reviewer saw, the commits are reverted
 * (newest first) in a worktree of that repository with hooks off, and the result is pushed without force, so a main
 * that moved meanwhile is never overwritten. Throws on any failure (a conflict, a merge commit, main moved).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { GitRunner } from '../coordinator/worktree.js';

const MAIN_REF = 'refs/heads/main';
const DIR_PREFIX = 'bullpen-release-hold-';
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const MAX_STDERR_CHARS = 300;
const NO_REPLACE_ENV = { GIT_NO_REPLACE_OBJECTS: '1' };
/** No hooks, whatever the fetched tree holds. */
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];

export interface RevertInput {
  /** Git as Bullpen itself (never a coordinator user). */
  trustedGit: GitRunner;
  /** Bullpen-owned dir the fresh repository is created in, and trusted git's cwd. */
  checkParentDir: string;
  repoUrl: string;
  /** Hardened GitHub credential env (buildHardenedGitAuthEnv), for the fetch and the push only. */
  authEnv: Record<string, string>;
  /** Bullpen's commit identity (buildGitIdentityEnv). */
  identityEnv: Record<string, string>;
  /** The main commit the reviewer saw: anything else on main refuses. */
  expectedHead: string;
  /** The commits to take back, newest first. */
  shas: readonly string[];
}

async function step(git: GitRunner, args: string[], cwd: string, env: Record<string, string>, what: string): Promise<string> {
  const result = await git(args, cwd, { ...NO_REPLACE_ENV, ...env });
  if (result.code !== 0) throw new Error(`${what} failed (exit ${result.code}): ${result.stderr.trim().slice(0, MAX_STDERR_CHARS)}`);
  return result.stdout.trim();
}

/** Reverts `shas` on main and pushes; resolves to main's new commit. */
export async function revertOnMain(input: RevertInput): Promise<string> {
  if (input.shas.length === 0 || !input.shas.every((sha) => SHA_PATTERN.test(sha))) throw new Error('nothing to revert');
  const dir = mkdtempSync(join(input.checkParentDir, DIR_PREFIX));
  try {
    const repo = join(dir, 'repo.git');
    const tree = join(dir, 'tree');
    const inRepo = (args: string[], what: string, env: Record<string, string> = {}): Promise<string> =>
      step(input.trustedGit, ['-C', repo, '--no-replace-objects', ...NO_HOOKS, ...args], input.checkParentDir, env, what);
    const inTree = (args: string[], what: string, env: Record<string, string> = {}): Promise<string> =>
      step(input.trustedGit, ['-C', tree, '--no-replace-objects', ...NO_HOOKS, ...args], input.checkParentDir, env, what);
    await step(input.trustedGit, ['init', '--quiet', '--bare', repo], input.checkParentDir, {}, 'git init');
    await inRepo(['fetch', '--quiet', '--no-tags', input.repoUrl, `+${MAIN_REF}:${MAIN_REF}`], 'git fetch of main', input.authEnv);
    const head = await inRepo(['rev-parse', '--verify', `${MAIN_REF}^{commit}`], 'git rev-parse of main');
    if (head !== input.expectedHead) throw new Error(`main moved to ${head} since the review`);
    await inRepo(['worktree', 'add', '--quiet', '--detach', tree, head], 'git worktree add');
    await inTree(['revert', '--no-edit', ...input.shas], 'git revert', input.identityEnv);
    const reverted = await inTree(['rev-parse', '--verify', 'HEAD^{commit}'], 'git rev-parse of the revert');
    if (!SHA_PATTERN.test(reverted)) throw new Error('the revert is not a commit id');
    await inRepo(['push', '--quiet', '--no-verify', input.repoUrl, `${reverted}:${MAIN_REF}`], 'git push of the revert to main', input.authEnv);
    return reverted;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
