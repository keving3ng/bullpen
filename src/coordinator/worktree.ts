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
 * BULLPEN-62: the guarded clone's setup, run as the guarded user with no credential at all. Main comes only from
 * `bundlePath` (written by Bullpen from its own fetch, see guarded-push.ts seedMainBundle), so no token-bearing git
 * ever runs in this guarded-writable repository. `origin` names the real repo URL (unauthenticated: a coordinator's
 * own fetch or push fails), and the worktree starts at the bundle's main on branch bullpen/<ticket>.
 */
export async function prepareGuardedWorktree(
  git: GitRunner,
  repoDir: string,
  worktreeDir: string,
  ticketId: string,
  bundlePath: string,
  repoUrl: string,
  env?: Record<string, string>,
): Promise<void> {
  if (!existsSync(join(repoDir, '.git'))) {
    mkdirSync(dirname(repoDir), { recursive: true });
    await runGit(git, ['init', '--quiet', repoDir], dirname(repoDir), env);
  }
  await runGit(git, ['config', 'remote.origin.url', repoUrl], repoDir, env);
  await runGit(git, ['fetch', '--quiet', '--no-tags', bundlePath, `+refs/heads/main:refs/remotes/${BASE_REF}`], repoDir, env);
  await runGit(git, ['worktree', 'prune'], repoDir, env);
  await runGit(git, ['worktree', 'add', '-B', branchName(ticketId), worktreeDir, BASE_REF], repoDir, env);
}

/**
 * Keeps the shared jonas-config clone current as a fetch cache: clones it if missing, otherwise only
 * fetches. It is never reset or checked out, because runs read their own per-run worktrees of it.
 */
export async function ensureToolRepo(git: GitRunner, toolRepoDir: string, repoUrl: string, env?: Record<string, string>): Promise<void> {
  if (!existsSync(join(toolRepoDir, '.git'))) {
    mkdirSync(dirname(toolRepoDir), { recursive: true });
    await runGit(git, ['clone', repoUrl, toolRepoDir], dirname(toolRepoDir), env);
    return;
  }
  await runGit(git, ['fetch', 'origin'], toolRepoDir, env);
}

/** Adds the run's own detached jonas-config worktree at origin/main, so no other run can rewrite what it executes. */
export async function addToolWorktree(git: GitRunner, toolRepoDir: string, toolWorktreeDir: string, env?: Record<string, string>): Promise<void> {
  await runGit(git, ['worktree', 'prune'], toolRepoDir, env);
  await runGit(git, ['worktree', 'add', '--detach', toolWorktreeDir, BASE_REF], toolRepoDir, env);
}

/** Best-effort: drops the run's jonas-config worktree registration; returns a message per git failure so the caller can log it. */
export async function removeToolWorktree(git: GitRunner, toolRepoDir: string, toolWorktreeDir: string): Promise<string[]> {
  if (!existsSync(toolRepoDir)) return [];
  const failures: string[] = [];
  const steps = [['worktree', 'remove', '--force', toolWorktreeDir], ['worktree', 'prune']];
  for (const args of steps) {
    const result = await git(args, toolRepoDir);
    if (result.code !== 0) failures.push(`git ${args.slice(0, 2).join(' ')} exited ${result.code}: ${result.stderr.slice(0, MAX_STDERR_CHARS)}`);
  }
  return failures;
}

/** Best-effort: clears stale worktree registrations, then deletes the ticket's branch (which a registration would block). Failures are ignored. */
export async function pruneAndDeleteBranch(git: GitRunner, repoDir: string, ticketId: string): Promise<void> {
  if (!existsSync(repoDir)) return;
  await git(['worktree', 'prune'], repoDir);
  await git(['branch', '-D', branchName(ticketId)], repoDir);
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
