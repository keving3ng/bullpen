import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { GitRunner } from './worktree.js';

/**
 * BULLPEN-212: deletes one branch on GitHub, only while it still points at the commit that was checked (git's
 * `--force-with-lease`: the server refuses when anything was pushed since). Runs as Bullpen, in a fresh repository
 * Bullpen owns, like the guarded push. Main is refused here whatever the caller checked.
 */

const DELETE_DIR_PREFIX = 'bullpen-delete-branch-';
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const MAIN_BRANCH = 'main';
const MAX_STDERR_CHARS = 300;

export interface DeleteBranchInput {
  trustedGit: GitRunner;
  /** Bullpen-owned dir (`${data}/guarded-push`) the fresh repository is created in, and trusted git's cwd. */
  checkParentDir: string;
  repoUrl: string;
  /** Hardened GitHub credential env (buildHardenedGitAuthEnv). */
  authEnv: Record<string, string>;
  branch: string;
  /** The commit the branch was checked at. */
  sha: string;
}

export async function deleteRemoteBranch(input: DeleteBranchInput): Promise<void> {
  if (input.branch === MAIN_BRANCH) throw new Error('refusing to delete main');
  if (!SHA_PATTERN.test(input.sha)) throw new Error('the checked commit is not a commit id');
  const dir = mkdtempSync(join(input.checkParentDir, DELETE_DIR_PREFIX));
  const step = async (args: string[], what: string, env?: Record<string, string>): Promise<void> => {
    const result = await input.trustedGit(args, input.checkParentDir, env);
    if (result.code !== 0) throw new Error(`${what} failed (exit ${result.code}): ${result.stderr.trim().slice(0, MAX_STDERR_CHARS)}`);
  };
  try {
    const repo = join(dir, 'repo.git');
    const ref = `refs/heads/${input.branch}`;
    await step(['init', '--quiet', '--bare', repo], 'git init');
    await step(['-C', repo, 'push', '--quiet', '--no-verify', `--force-with-lease=${ref}:${input.sha}`, input.repoUrl, `:${ref}`], 'git delete of the branch', input.authEnv);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
