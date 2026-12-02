import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** `env` is merged over the runner's base env (used for the GitHub credential helper). */
export type GitRunner = (args: string[], cwd: string, env?: Record<string, string>) => Promise<{ code: number; stdout: string; stderr: string }>;

const BASE_REF = 'origin/main';
const MAX_STDERR_CHARS = 500;

export function branchName(ticketId: string): string {
  return `bullpen/${ticketId}`;
}

async function runGit(git: GitRunner, args: string[], cwd: string, env: Record<string, string> | undefined): Promise<void> {
  const result = await git(args, cwd, env);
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
  env?: Record<string, string>,
): Promise<void> {
  if (!existsSync(join(repoDir, '.git'))) {
    // The repos directory may not exist yet on a fresh volume; git clone needs its cwd. (With isolation
    // on, the Supervisor and boot prep have already created it owned by coord, so this is a no-op.)
    mkdirSync(dirname(repoDir), { recursive: true });
    await runGit(git, ['clone', repoUrl, repoDir], dirname(repoDir), env);
  }
  await runGit(git, ['fetch', 'origin'], repoDir, env);
  await runGit(git, ['worktree', 'prune'], repoDir, env);
  await runGit(git, ['worktree', 'add', '-B', branchName(ticketId), worktreeDir, BASE_REF], repoDir, env);
}

/**
 * Keeps the tool-only checkout (jonas-config) current: clones it if missing, otherwise fetches and resets
 * hard to origin/main. It is never edited, so a hard reset is safe.
 */
export async function ensureToolRepo(git: GitRunner, toolRepoDir: string, repoUrl: string, env?: Record<string, string>): Promise<void> {
  if (!existsSync(join(toolRepoDir, '.git'))) {
    mkdirSync(dirname(toolRepoDir), { recursive: true });
    await runGit(git, ['clone', repoUrl, toolRepoDir], dirname(toolRepoDir), env);
    return;
  }
  await runGit(git, ['fetch', 'origin'], toolRepoDir, env);
  await runGit(git, ['reset', '--hard', BASE_REF], toolRepoDir, env);
}

/**
 * Best-effort removal: tolerates a missing repo or worktree, and always deletes the directory through
 * `removeTree` (which runs as coord under isolation: root never deletes recursively in a coord-writable tree).
 */
export async function removeWorktree(
  git: GitRunner,
  repoDir: string,
  worktreeDir: string,
  ticketId: string,
  removeTree: (path: string) => Promise<void>,
): Promise<void> {
  if (existsSync(repoDir)) {
    await git(['worktree', 'remove', '--force', worktreeDir], repoDir);
    await git(['branch', '-D', branchName(ticketId)], repoDir);
  }
  await removeTree(worktreeDir);
}
