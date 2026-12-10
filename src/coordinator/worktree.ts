import { existsSync, lstatSync, mkdirSync } from 'node:fs';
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
  // BULLPEN-133: a setup that failed before the worktree was added has nothing to remove; only prune.
  const removal = existsSync(toolWorktreeDir) ? [['worktree', 'remove', '--force', toolWorktreeDir]] : [];
  const steps = [...removal, ['worktree', 'prune']];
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

/** BULLPEN-73: where a run's unpushed work is kept before its worktree and ticket branch are removed (the full run id). */
export function savedBranchFor(ticketId: string, runId: string): string {
  return `bullpen-saved/${ticketId}-${runId}`;
}

export type SaveUnpushedOutcome =
  | { kind: 'none' }
  /** `commits`: commits kept that no remote-tracking ref contains (a snapshot of uncommitted changes counts as one). */
  | { kind: 'saved'; branches: string[]; commits: number; uncommitted: boolean }
  | { kind: 'failed'; message: string };

/** Never tried: a saved branch is never overwritten, so a clash takes the next free suffix, up to this many. */
const MAX_SAVED_NAME_TRIES = 20;
/**
 * The snapshot of uncommitted changes is bounded: more files, a bigger file or more in total than this and the work
 * dir is kept instead (never deleted, never copied into the clone). Keeps a nearly full disk from growing and a stray
 * dump or artifact out of the clone.
 */
export const SNAPSHOT_MAX_FILES = 500;
export const SNAPSHOT_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const SNAPSHOT_MAX_TOTAL_BYTES = 10 * 1024 * 1024;
/** Uncommitted files that look like credentials are never copied into the shared clone (the work dir is kept instead). */
const SECRET_NAME_PATTERNS = [
  /^\.env(\..+)?$/i, /\.(pem|key|p12|pfx|keystore|jks)$/i, /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^\.(netrc|npmrc|pypirc|git-credentials)$/i, /^credentials(\.[a-z]+)?$/i, /^secrets?(\.[a-z]+)?$/i, /\.(token|secret)$/i, /^token(\.[a-z]+)?$/i,
];

/** By file name only (an ordinary `tokenizer.ts` or `secrets-manager.ts` source file is not a credential). */
export function looksLikeSecret(path: string): boolean {
  const name = path.split('/').at(-1) ?? path;
  return SECRET_NAME_PATTERNS.some((pattern) => pattern.test(name));
}

const SNAPSHOT_IDENTITY = { GIT_AUTHOR_NAME: 'Bullpen', GIT_AUTHOR_EMAIL: 'bullpen@localhost', GIT_COMMITTER_NAME: 'Bullpen', GIT_COMMITTER_EMAIL: 'bullpen@localhost' };

type SavedTip =
  | { kind: 'saved'; branch: string; nextSuffix: number }
  | { kind: 'failed'; outcome: SaveUnpushedOutcome }
  | { kind: 'exhausted' };

/** Names a new branch `base`, `base-2`, ... (the first not taken, from `suffixStart`) at `tip`. */
async function saveTipAsBranch(git: GitRunner, repoDir: string, base: string, tip: string, suffixStart: number): Promise<SavedTip> {
  let suffix = suffixStart;
  while (suffix <= MAX_SAVED_NAME_TRIES) {
    const branch = suffix === 1 ? base : `${base}-${suffix}`;
    suffix += 1;
    const taken = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repoDir);
    if (taken.code === 0) continue;
    // Without -f: git itself refuses an existing name, so a saved branch is never overwritten.
    const created = await git(['branch', branch, tip], repoDir);
    if (created.code !== 0) return { kind: 'failed', outcome: gitFailure('branch', created) };
    return { kind: 'saved', branch, nextSuffix: suffix };
  }
  return { kind: 'exhausted' };
}

function gitFailure(what: string, result: { code: number; stderr: string }): SaveUnpushedOutcome {
  return { kind: 'failed', message: `git ${what} exited ${result.code}: ${result.stderr.slice(0, MAX_STDERR_CHARS)}` };
}

/**
 * The worktree's uncommitted changes (tracked and untracked, .gitignore respected) as a commit on top of HEAD, made
 * through a temporary index so the worktree's own index and files are not touched. Undefined: nothing uncommitted.
 */
async function snapshotUncommitted(git: GitRunner, worktreeDir: string): Promise<{ commit: string | undefined } | SaveUnpushedOutcome> {
  if (!existsSync(worktreeDir)) return { commit: undefined };
  const status = await git(['status', '--porcelain', '--untracked-files=all'], worktreeDir);
  if (status.code !== 0) return gitFailure('status', status);
  if (status.stdout.trim() === '') return { commit: undefined };
  // Everything the snapshot will hold: tracked changes against HEAD, staged or not (new staged files included), and
  // untracked files that are not ignored. The bounds and the secret check apply to every one that exists.
  const tracked = await git(['diff', '--name-only', '-z', '--no-renames', 'HEAD'], worktreeDir);
  if (tracked.code !== 0) return gitFailure('diff', tracked);
  const untracked = await git(['ls-files', '-z', '--others', '--exclude-standard'], worktreeDir);
  if (untracked.code !== 0) return gitFailure('ls-files', untracked);
  const paths = [...new Set(`${tracked.stdout}\0${untracked.stdout}`.split('\0').filter((path) => path !== ''))];
  if (paths.length > SNAPSHOT_MAX_FILES) return { kind: 'failed', message: `${paths.length} uncommitted files, over the snapshot limit of ${SNAPSHOT_MAX_FILES}` };
  let total = 0;
  for (const path of paths) {
    let bytes = 0;
    try {
      // lstat: a symlink is measured (and saved) as the link itself, never followed.
      bytes = lstatSync(join(worktreeDir, path)).size;
    } catch {
      continue; // deleted: nothing to measure, nothing copied
    }
    if (looksLikeSecret(path)) return { kind: 'failed', message: `uncommitted file ${path} looks like a secret: not copied into the clone` };
    if (bytes > SNAPSHOT_MAX_FILE_BYTES) return { kind: 'failed', message: `uncommitted file ${path} is ${bytes} bytes, over the snapshot limit of ${SNAPSHOT_MAX_FILE_BYTES}` };
    total += bytes;
  }
  if (total > SNAPSHOT_MAX_TOTAL_BYTES) return { kind: 'failed', message: `uncommitted files total ${total} bytes, over the snapshot limit of ${SNAPSHOT_MAX_TOTAL_BYTES}` };
  const gitDir = await git(['rev-parse', '--absolute-git-dir'], worktreeDir);
  if (gitDir.code !== 0) return gitFailure('rev-parse', gitDir);
  const env = { ...SNAPSHOT_IDENTITY, GIT_INDEX_FILE: join(gitDir.stdout.trim(), 'bullpen-snapshot-index') };
  for (const [what, args] of [['read-tree', ['read-tree', 'HEAD']], ['add', ['add', '-A', '--', '.']]] as const) {
    const step = await git([...args], worktreeDir, env);
    if (step.code !== 0) return gitFailure(what, step);
  }
  const tree = await git(['write-tree'], worktreeDir, env);
  if (tree.code !== 0) return gitFailure('write-tree', tree);
  const commit = await git(['commit-tree', tree.stdout.trim(), '-p', 'HEAD', '-m', 'Bullpen: uncommitted changes saved before the worktree was removed'], worktreeDir, env);
  if (commit.code !== 0) return gitFailure('commit-tree', commit);
  return { commit: commit.stdout.trim() };
}

/**
 * BULLPEN-73: before the ticket branch and worktree are deleted, keeps the unpushed work. `git` is the supervisor's
 * runner for that clone: the coordinator user (or the guarded user) under isolation, never root, so nothing a
 * coordinator planted in the worktree or clone config runs with more rights than the coordinator already has.
 * Two tips are kept when they hold commits no remote-tracking ref contains: the worktree's own HEAD (whatever branch or
 * detached HEAD the coordinator left it on), with a snapshot commit of its uncommitted changes on top, and the ticket
 * branch `bullpen/<ticket>` when the worktree is not on it. Each goes to savedBranchFor(ticket, run) or, for the
 * second or on a clash, the next free `-2`, `-3`... name: a saved branch is never overwritten. `none`: nothing
 * unpushed. `failed`: the caller must keep the worktree (never delete unpushed work it could not save).
 */
export async function saveUnpushedBranch(git: GitRunner, repoDir: string, ticketId: string, runId: string, worktreeDir?: string): Promise<SaveUnpushedOutcome> {
  if (!existsSync(repoDir)) return { kind: 'none' };
  const tips: string[] = [];
  let uncommitted = false;
  if (worktreeDir !== undefined && existsSync(join(worktreeDir, '.git'))) {
    const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD'], worktreeDir);
    if (head.code !== 0) return gitFailure('rev-parse HEAD', head);
    const snapshot = await snapshotUncommitted(git, worktreeDir);
    if ('kind' in snapshot) return snapshot;
    uncommitted = snapshot.commit !== undefined;
    tips.push(snapshot.commit ?? head.stdout.trim());
  }
  const ticketRef = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branchName(ticketId)}`], repoDir);
  if (ticketRef.code === 0) tips.push(ticketRef.stdout.trim());
  // A tip is kept when it holds commits that neither a remote-tracking ref nor an already kept tip contains.
  const keep: string[] = [];
  let commits = 0;
  for (const tip of tips) {
    const counted = await git(['rev-list', '--count', tip, '--not', '--remotes', ...keep], repoDir);
    const count = Number(counted.stdout.trim());
    if (counted.code !== 0 || !Number.isSafeInteger(count)) return gitFailure('rev-list', counted);
    if (count === 0) continue;
    keep.push(tip);
    commits += count;
  }
  if (keep.length === 0) return { kind: 'none' };
  const base = savedBranchFor(ticketId, runId);
  const branches: string[] = [];
  let suffix = 1;
  for (const tip of keep) {
    const result = await saveTipAsBranch(git, repoDir, base, tip, suffix);
    if (result.kind === 'failed') return result.outcome;
    if (result.kind === 'exhausted') return { kind: 'failed', message: `every saved branch name from ${base} is taken` };
    branches.push(result.branch);
    suffix = result.nextSuffix;
  }
  return { kind: 'saved', branches, commits, uncommitted };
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
