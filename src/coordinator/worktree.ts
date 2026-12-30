import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type GitRunner = (args: string[], cwd: string, env?: Record<string, string>) => Promise<{ code: number; stdout: string; stderr: string }>;

export const BASE_REF = 'origin/main';
const ORIGIN_FETCH_SPEC = '+refs/heads/*:refs/remotes/origin/*';
const MAX_STDERR_CHARS = 500;
const PACKAGE_DIR = /(?:^|\/)node_modules\/?$/;
const IGNORED_ENTRIES = ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'];

export function branchName(ticketId: string): string {
  return `bullpen/${ticketId}`;
}

async function runGit(git: GitRunner, args: string[], cwd: string, env: Record<string, string> | undefined): Promise<void> {
  const result = await git(args, cwd, env);
  if (result.code === 0) return;
  const subcommand = args[0] ?? '';
  throw new Error(`git ${subcommand} failed (exit ${result.code}): ${result.stderr.slice(0, MAX_STDERR_CHARS)}`);
}

export async function seedRepoFromBundle(
  git: GitRunner,
  repoDir: string,
  bundlePath: string,
  repoUrl: string,
  env?: Record<string, string>,
): Promise<void> {
  if (!existsSync(join(repoDir, '.git'))) {
    mkdirSync(dirname(repoDir), { recursive: true });
    await runGit(git, ['init', '--quiet', repoDir], dirname(repoDir), env);
  }
  await runGit(git, ['config', '--replace-all', 'remote.origin.url', repoUrl], repoDir, env);
  await runGit(git, ['config', '--replace-all', 'remote.origin.fetch', ORIGIN_FETCH_SPEC], repoDir, env);
  await runGit(git, ['fetch', '--quiet', '--no-tags', bundlePath, `+refs/heads/main:refs/remotes/${BASE_REF}`], repoDir, env);
}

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

export async function addToolWorktree(git: GitRunner, toolRepoDir: string, toolWorktreeDir: string, env?: Record<string, string>): Promise<void> {
  await runGit(git, ['worktree', 'prune'], toolRepoDir, env);
  await runGit(git, ['worktree', 'add', '--detach', toolWorktreeDir, BASE_REF], toolRepoDir, env);
}

export async function removeIgnoredPackages(git: GitRunner, worktreeDir: string, removeTree: (path: string) => Promise<void>): Promise<void> {
  if (!existsSync(worktreeDir)) return;
  const listed = await git(IGNORED_ENTRIES, worktreeDir);
  if (listed.code !== 0) throw new Error(`git ls-files failed (exit ${listed.code}): ${listed.stderr.slice(0, MAX_STDERR_CHARS)}`);
  for (const entry of listed.stdout.split('\0').filter((path) => PACKAGE_DIR.test(path))) await removeTree(join(worktreeDir, entry.replace(/\/$/, '')));
}

export async function removeToolWorktree(git: GitRunner, toolRepoDir: string, toolWorktreeDir: string): Promise<string[]> {
  if (!existsSync(toolRepoDir)) return [];
  const failures: string[] = [];
  const removal = existsSync(toolWorktreeDir) ? [['worktree', 'remove', '--force', toolWorktreeDir]] : [];
  const steps = [...removal, ['worktree', 'prune']];
  for (const args of steps) {
    const result = await git(args, toolRepoDir);
    if (result.code !== 0) failures.push(`git ${args.slice(0, 2).join(' ')} exited ${result.code}: ${result.stderr.slice(0, MAX_STDERR_CHARS)}`);
  }
  return failures;
}

export async function pruneAndDeleteBranch(git: GitRunner, repoDir: string, ticketId: string): Promise<void> {
  if (!existsSync(repoDir)) return;
  await git(['worktree', 'prune'], repoDir);
  await git(['branch', '-D', branchName(ticketId)], repoDir);
}

export function savedBranchFor(ticketId: string, runId: string): string {
  return `bullpen-saved/${ticketId}-${runId}`;
}

export type SaveUnpushedOutcome =
  | { kind: 'none' }
  | { kind: 'saved'; branches: string[]; commits: number; uncommitted: boolean; bundle?: string }
  | { kind: 'failed'; message: string; refused?: true };

type FailedSave = Extract<SaveUnpushedOutcome, { kind: 'failed' }>;

const MAX_SAVED_NAME_TRIES = 20;
export const SNAPSHOT_MAX_FILES = 500;
export const SNAPSHOT_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const SNAPSHOT_MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const ENV_FILE_NAME = /^\.env(\..+)?$/i;

const SECRET_NAME_PATTERNS = [
  ENV_FILE_NAME, /\.(pem|key|p12|pfx|keystore|jks)$/i, /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^\.(netrc|npmrc|pypirc|git-credentials)$/i, /^credentials(\.[a-z]+)?$/i, /^secrets?(\.[a-z]+)?$/i, /\.(token|secret)$/i, /^token(\.[a-z]+)?$/i,
];

const SOURCE_CODE_NAME = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|swift|kt|java|rb)$/i;

export function looksLikeSecret(path: string): boolean {
  const name = path.split('/').at(-1) ?? path;
  return SECRET_NAME_PATTERNS.some((pattern) => pattern.test(name));
}

const SNAPSHOT_IDENTITY = { GIT_AUTHOR_NAME: 'Bullpen', GIT_AUTHOR_EMAIL: 'bullpen@localhost', GIT_COMMITTER_NAME: 'Bullpen', GIT_COMMITTER_EMAIL: 'bullpen@localhost' };

type SavedTip =
  | { kind: 'saved'; branch: string; nextSuffix: number }
  | { kind: 'failed'; outcome: SaveUnpushedOutcome }
  | { kind: 'exhausted' };

async function saveTipAsBranch(git: GitRunner, repoDir: string, base: string, tip: string, suffixStart: number): Promise<SavedTip> {
  let suffix = suffixStart;
  while (suffix <= MAX_SAVED_NAME_TRIES) {
    const branch = suffix === 1 ? base : `${base}-${suffix}`;
    suffix += 1;
    const taken = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repoDir);
    if (taken.code === 0) continue;
    const created = await git(['branch', branch, tip], repoDir);
    if (created.code !== 0) return { kind: 'failed', outcome: gitFailure('branch', created) };
    return { kind: 'saved', branch, nextSuffix: suffix };
  }
  return { kind: 'exhausted' };
}

function gitFailure(what: string, result: { code: number; stderr: string }): FailedSave {
  return { kind: 'failed', message: `git ${what} exited ${result.code}: ${result.stderr.slice(0, MAX_STDERR_CHARS)}` };
}

async function snapshotUncommitted(git: GitRunner, worktreeDir: string): Promise<{ commit: string | undefined } | FailedSave> {
  if (!existsSync(worktreeDir)) return { commit: undefined };
  const status = await git(['status', '--porcelain', '--untracked-files=all'], worktreeDir);
  if (status.code !== 0) return gitFailure('status', status);
  if (status.stdout.trim() === '') return { commit: undefined };
  const tracked = await git(['diff', '--name-only', '-z', '--no-renames', 'HEAD'], worktreeDir);
  if (tracked.code !== 0) return gitFailure('diff', tracked);
  const committed = await git(['diff', '--name-only', '-z', '--no-renames', '--diff-filter=a', 'HEAD'], worktreeDir);
  if (committed.code !== 0) return gitFailure('diff', committed);
  const committedSources = new Set(committed.stdout.split('\0').filter((path) => SOURCE_CODE_NAME.test(path) && !ENV_FILE_NAME.test(path.split('/').at(-1) ?? path)));
  const untracked = await git(['ls-files', '-z', '--others', '--exclude-standard'], worktreeDir);
  if (untracked.code !== 0) return gitFailure('ls-files', untracked);
  const paths = [...new Set(`${tracked.stdout}\0${untracked.stdout}`.split('\0').filter((path) => path !== ''))];
  if (paths.length > SNAPSHOT_MAX_FILES) return { kind: 'failed', message: `${paths.length} uncommitted files, over the snapshot limit of ${SNAPSHOT_MAX_FILES}`, refused: true };
  let total = 0;
  for (const path of paths) {
    let bytes = 0;
    try {
      bytes = lstatSync(join(worktreeDir, path)).size;
    } catch {
      continue;
    }
    if (looksLikeSecret(path) && !committedSources.has(path)) return { kind: 'failed', message: `uncommitted file ${path} looks like a secret: not copied into the clone`, refused: true };
    if (bytes > SNAPSHOT_MAX_FILE_BYTES) return { kind: 'failed', message: `uncommitted file ${path} is ${bytes} bytes, over the snapshot limit of ${SNAPSHOT_MAX_FILE_BYTES}`, refused: true };
    total += bytes;
  }
  if (total > SNAPSHOT_MAX_TOTAL_BYTES) return { kind: 'failed', message: `uncommitted files total ${total} bytes, over the snapshot limit of ${SNAPSHOT_MAX_TOTAL_BYTES}`, refused: true };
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

async function headOf(git: GitRunner, worktreeDir: string): Promise<{ head: string } | FailedSave> {
  const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD'], worktreeDir);
  return head.code === 0 ? { head: head.stdout.trim() } : gitFailure('rev-parse HEAD', head);
}

export async function saveUnpushedBranch(git: GitRunner, repoDir: string, ticketId: string, runId: string, worktreeDir?: string): Promise<SaveUnpushedOutcome> {
  if (!existsSync(repoDir)) return { kind: 'none' };
  if (worktreeDir === undefined || !existsSync(join(worktreeDir, '.git'))) return saveTips(git, repoDir, ticketId, runId, [], false);
  const at = await headOf(git, worktreeDir);
  if ('kind' in at) return at;
  const snapshot = await snapshotUncommitted(git, worktreeDir);
  if ('kind' in snapshot) return snapshot;
  return saveTips(git, repoDir, ticketId, runId, [snapshot.commit ?? at.head], snapshot.commit !== undefined);
}

export async function saveCommitsOnly(git: GitRunner, repoDir: string, ticketId: string, runId: string, worktreeDir: string): Promise<{ head: string; branches: string[] } | FailedSave> {
  const at = await headOf(git, worktreeDir);
  if ('kind' in at) return at;
  const saved = await saveTips(git, repoDir, ticketId, runId, [at.head], false);
  if (saved.kind === 'failed') return saved;
  return { head: at.head, branches: saved.kind === 'saved' ? saved.branches : [] };
}

async function saveTips(git: GitRunner, repoDir: string, ticketId: string, runId: string, worktreeTips: readonly string[], uncommitted: boolean): Promise<SaveUnpushedOutcome> {
  const tips = [...worktreeTips];
  const ticketRef = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branchName(ticketId)}`], repoDir);
  if (ticketRef.code === 0) tips.push(ticketRef.stdout.trim());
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
