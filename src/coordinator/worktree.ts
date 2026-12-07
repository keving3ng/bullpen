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

/**
 * BULLPEN-62: brings `repoDir` (a coordinator-writable clone) up to date with no credential at all. Main comes only
 * from `bundlePath`, written by Bullpen from its own fetch in a fresh repository it owns (guarded-push.ts
 * seedMainBundle), so no token-bearing git ever runs in a directory a coordinator can write: nothing planted in the
 * clone's config (credential helpers, hooks, fsmonitor, proxies, URL rewrites, includes) can see or redirect a token.
 * A missing clone is created with `git init`; `origin` names the real repo URL, and main lands in origin/main.
 */
export async function seedRepoFromBundle(
  git: GitRunner,
  repoDir: string,
  bundlePath: string,
  repoUrl: string,
  env?: Record<string, string>,
): Promise<void> {
  if (!existsSync(join(repoDir, '.git'))) {
    // The repos directory may not exist yet on a fresh volume; git init needs its cwd. (With isolation on, the
    // Supervisor and boot prep have already created it owned by the clone's user, so this is a no-op.)
    mkdirSync(dirname(repoDir), { recursive: true });
    await runGit(git, ['init', '--quiet', repoDir], dirname(repoDir), env);
  }
  await runGit(git, ['config', 'remote.origin.url', repoUrl], repoDir, env);
  await runGit(git, ['fetch', '--quiet', '--no-tags', bundlePath, `+refs/heads/main:refs/remotes/${BASE_REF}`], repoDir, env);
}

/**
 * The run's worktree on branch bullpen/<ticket> at the bundle's main (seedRepoFromBundle first). Used for every
 * project clone: coord's under `${data}/repos`, the guarded user's under `${data}/guarded-repos`.
 */
export async function prepareWorktreeFromBundle(
  git: GitRunner,
  repoDir: string,
  worktreeDir: string,
  ticketId: string,
  bundlePath: string,
  repoUrl: string,
  env?: Record<string, string>,
): Promise<void> {
  await seedRepoFromBundle(git, repoDir, bundlePath, repoUrl, env);
  await runGit(git, ['worktree', 'prune'], repoDir, env);
  await runGit(git, ['worktree', 'add', '-B', branchName(ticketId), worktreeDir, BASE_REF], repoDir, env);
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

/** BULLPEN-73: where a run's unpushed commits are kept before its worktree and ticket branch are removed. */
export function savedBranchFor(ticketId: string, runId: string): string {
  return `bullpen-saved/${ticketId}-${runId.slice(0, 8)}`;
}

export type SaveUnpushedOutcome = { kind: 'none' } | { kind: 'saved'; branch: string; commits: number } | { kind: 'failed'; message: string };

/**
 * BULLPEN-73: before the ticket branch is deleted, keeps its commits that no remote-tracking ref contains (unpushed)
 * on savedBranchFor(ticket, run). `none`: no repo, no branch, or nothing unpushed. `failed`: the caller must keep
 * the worktree (never delete unpushed work it could not save).
 */
export async function saveUnpushedBranch(git: GitRunner, repoDir: string, ticketId: string, runId: string): Promise<SaveUnpushedOutcome> {
  if (!existsSync(repoDir)) return { kind: 'none' };
  const ref = `refs/heads/${branchName(ticketId)}`;
  const exists = await git(['rev-parse', '--verify', '--quiet', ref], repoDir);
  if (exists.code !== 0) return { kind: 'none' };
  const counted = await git(['rev-list', '--count', ref, '--not', '--remotes'], repoDir);
  const commits = Number(counted.stdout.trim());
  if (counted.code !== 0 || !Number.isSafeInteger(commits)) return { kind: 'failed', message: `git rev-list exited ${counted.code}: ${counted.stderr.slice(0, MAX_STDERR_CHARS)}` };
  if (commits === 0) return { kind: 'none' };
  const branch = savedBranchFor(ticketId, runId);
  const saved = await git(['branch', '-f', branch, ref], repoDir);
  if (saved.code !== 0) return { kind: 'failed', message: `git branch exited ${saved.code}: ${saved.stderr.slice(0, MAX_STDERR_CHARS)}` };
  return { kind: 'saved', branch, commits };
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
