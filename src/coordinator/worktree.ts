import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export type GitRunner = (args: string[], cwd: string) => Promise<{ code: number; stdout: string; stderr: string }>;

const BASE_REF = 'origin/main';
const MAX_STDERR_CHARS = 500;

export function branchName(ticketId: string): string {
  return `bullpen/${ticketId}`;
}

async function runGit(git: GitRunner, args: string[], cwd: string): Promise<void> {
  const result = await git(args, cwd);
  if (result.code === 0) return;
  const subcommand = args[0] ?? '';
  throw new Error(`git ${subcommand} failed (exit ${result.code}): ${result.stderr.slice(0, MAX_STDERR_CHARS)}`);
}

/** Clones `repoUrl` into `repoDir` if needed, fetches, and adds `worktreeDir` on branch bullpen/<ticket> at origin/main. */
export async function prepareWorktree(
  git: GitRunner,
  repoDir: string,
  worktreeDir: string,
  ticketId: string,
  repoUrl: string,
): Promise<void> {
  if (!existsSync(join(repoDir, '.git'))) {
    await runGit(git, ['clone', repoUrl, repoDir], dirname(repoDir));
  }
  await runGit(git, ['fetch', 'origin'], repoDir);
  await runGit(git, ['worktree', 'prune'], repoDir);
  await runGit(git, ['worktree', 'add', '-B', branchName(ticketId), worktreeDir, BASE_REF], repoDir);
}

/** Best-effort removal: tolerates a missing repo or worktree, and always deletes the directory. */
export async function removeWorktree(git: GitRunner, repoDir: string, worktreeDir: string, ticketId: string): Promise<void> {
  if (existsSync(repoDir)) {
    await git(['worktree', 'remove', '--force', worktreeDir], repoDir);
    await git(['branch', '-D', branchName(ticketId)], repoDir);
  }
  await rm(worktreeDir, { recursive: true, force: true });
}
