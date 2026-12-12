import { closeSync, constants, fstatSync, mkdtempSync, openSync, readSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { deniedMatches } from './denied-paths.js';
import { parseRawDiff } from './docs-guard.js';
import type { GitRunner } from './worktree.js';

/**
 * BULLPEN-62: Bullpen's own push for a project with denied_paths. The coordinator holds no GitHub credential, so
 * it only commits; after a done run this module, not the coordinator's model, decides what reaches GitHub:
 *
 * 1. As the coordinator user, the worktree's HEAD is written to a git bundle in the run dir (a snapshot: later
 *    changes to the worktree or the shared clone do not change what is checked).
 * 2. As Bullpen, in a fresh bare repository Bullpen owns, main is fetched straight from the repo URL and the
 *    bundle is copied in (no symlinks, regular files only) and fetched as the candidate.
 * 3. Every path changed by any commit between main and the candidate (`git log --raw -z --no-renames -m`,
 *    so a rename names both its old and new path and a deletion its old one) plus the net diff is listed, and
 *    matched against the project's denied globs.
 * 4. Only when nothing matches is the candidate pushed, from that same fresh repository, so what is pushed is
 *    exactly what was checked.
 */

const MAIN_REF = 'refs/heads/main';
const FRESH_MAIN_REF = 'refs/remotes/origin/main';
const CANDIDATE_REF = 'refs/heads/candidate';
const CHECK_DIR_PREFIX = 'bullpen-guarded-push-';
const BUNDLE_COPY_NAME = 'candidate.bundle';
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const MAX_STDERR_CHARS = 300;
/** The largest bundle Bullpen copies; a repository that needs more is not one this check is for. */
export const MAX_BUNDLE_BYTES = 512 * 1024 * 1024;
const COPY_CHUNK_BYTES = 1024 * 1024;
const READ_SAFELY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const NO_REPLACE_ENV = { GIT_NO_REPLACE_OBJECTS: '1' };

export interface GuardedPushInput {
  /** Git as the coordinator user (the worktree belongs to it). */
  coordGit: GitRunner;
  /** Git as Bullpen itself, for everything after the bundle. */
  trustedGit: GitRunner;
  /** The run's worktree, whose HEAD is the candidate. */
  worktreeDir: string;
  /** Where the coordinator user writes the bundle (a coord-owned run dir). */
  bundlePath: string;
  /** Bullpen-owned dir the fresh check repository is created in, and trusted git's cwd. */
  checkParentDir: string;
  repoUrl: string;
  /** GitHub credential helper env for the fetch and push (never on a command line). */
  authEnv: Record<string, string>;
  /** `refs/heads/main` (push mode) or the PR branch (PR mode, force-pushed: the branch is the ticket's own). */
  targetRef: string;
  deniedPatterns: readonly string[];
  /**
   * Where the checked bundle is kept when the commit is refused or not pushed (a Bullpen-owned path no coordinator
   * can write), so the evidence Kevin reviews cannot be moved or deleted. Absent: not kept.
   */
  heldBundlePath?: string;
}

export type GuardedPushOutcome =
  | { kind: 'pushed'; commit: string; base: string; paths: string[] }
  | { kind: 'denied'; commit: string; base: string; paths: string[]; matches: string[] }
  | { kind: 'failed'; message: string; commit?: string };

class StepError extends Error {}

async function step(git: GitRunner, args: string[], cwd: string, env: Record<string, string> | undefined, what: string): Promise<string> {
  const result = await git(args, cwd, env);
  if (result.code !== 0) throw new StepError(`${what} failed (exit ${result.code}): ${result.stderr.trim().slice(0, MAX_STDERR_CHARS)}`);
  return result.stdout;
}

/** Copies `input` to `output` in bounded chunks; throws once more than `maxBytes` were read. */
function copyChunks(input: number, output: number, maxBytes: number): void {
  const buffer = Buffer.alloc(COPY_CHUNK_BYTES);
  let total = 0;
  let read = readSync(input, buffer, 0, buffer.length, null);
  while (read > 0) {
    total += read;
    if (total > maxBytes) throw new StepError(`the commit bundle is larger than ${maxBytes} bytes`);
    writeSync(output, buffer, 0, read);
    read = readSync(input, buffer, 0, buffer.length, null);
  }
}

/** Copies a coord-written file Bullpen must not follow: regular file only, no symlink, no FIFO, bounded. */
export function copyCoordFile(source: string, target: string, maxBytes: number = MAX_BUNDLE_BYTES): void {
  const input = openSync(source, READ_SAFELY);
  try {
    if (!fstatSync(input).isFile()) throw new StepError('the commit bundle is not a regular file');
    const output = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      copyChunks(input, output, maxBytes);
    } finally {
      closeSync(output);
    }
  } finally {
    closeSync(input);
  }
}

/**
 * Paths from `--raw -z` output, distinct and in order. Each record is a `:modes shas status` header then the path
 * verbatim (parseRawDiff), so a path that starts with a newline is never confused with a commit separator.
 */
export function parseChangedPaths(stdout: string): string[] {
  return [...new Set(parseRawDiff(stdout).map((change) => change.path))];
}

const SEED_DIR_PREFIX = 'bullpen-guarded-seed-';
const SEED_BUNDLE_NAME = 'main.bundle';
/** The fresh bare repository inside a seed dir (BULLPEN-163: the release job reads main's history from it). */
export const SEED_REPO_NAME = 'repo.git';

export interface SeedInput {
  /** Git as Bullpen itself (never a coordinator user). */
  trustedGit: GitRunner;
  /** Bullpen-owned dir (`${data}/guarded-push`) the fresh repository is created in, and trusted git's cwd. */
  checkParentDir: string;
  repoUrl: string;
  /** Hardened GitHub credential env (buildHardenedGitAuthEnv). */
  authEnv: Record<string, string>;
}

export interface SeedBundle {
  /** The fresh Bullpen-owned dir holding the bundle; the caller removes it once the bundle is copied. */
  dir: string;
  bundlePath: string;
  commit: string;
}

/**
 * BULLPEN-62: main of a guarded project, fetched by Bullpen into a fresh bare repository it owns and written to a
 * bundle. The guarded clone is then set up from this bundle with no credential (worktree.ts prepareGuardedWorktree),
 * so token-bearing git never runs in a directory the guarded coordinator can write. Throws on any failure (after
 * removing its dir).
 */
export async function seedMainBundle(input: SeedInput): Promise<SeedBundle> {
  const dir = mkdtempSync(join(input.checkParentDir, SEED_DIR_PREFIX));
  try {
    const repo = join(dir, SEED_REPO_NAME);
    const bundlePath = join(dir, SEED_BUNDLE_NAME);
    const git = (args: string[], what: string, env: Record<string, string> = {}): Promise<string> =>
      step(input.trustedGit, ['-C', repo, '--no-replace-objects', ...args], input.checkParentDir, { ...NO_REPLACE_ENV, ...env }, what);
    await step(input.trustedGit, ['init', '--quiet', '--bare', repo], input.checkParentDir, NO_REPLACE_ENV, 'git init');
    await git(['fetch', '--quiet', '--no-tags', input.repoUrl, `+${MAIN_REF}:${MAIN_REF}`], 'git fetch of main', input.authEnv);
    const commit = (await git(['rev-parse', '--verify', `${MAIN_REF}^{commit}`], 'git rev-parse of main')).trim();
    if (!SHA_PATTERN.test(commit)) throw new StepError('main is not a commit id');
    await git(['bundle', 'create', '--quiet', bundlePath, MAIN_REF], 'git bundle of main');
    return { dir, bundlePath, commit };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Checks the run's HEAD against the denied globs and pushes it only when nothing matches. Never throws. */
export async function guardedPush(input: GuardedPushInput): Promise<GuardedPushOutcome> {
  let checkDir: string | undefined;
  let commit: string | undefined;
  let bundleCopy: string | undefined;
  const keep = (): void => {
    if (input.heldBundlePath === undefined || bundleCopy === undefined) return;
    try {
      renameSync(bundleCopy, input.heldBundlePath);
    } catch {
      // Best effort: the commit id is still named in the block reason.
    }
  };
  try {
    await step(input.coordGit, ['bundle', 'create', input.bundlePath, 'HEAD'], input.worktreeDir, NO_REPLACE_ENV, 'git bundle of the run\'s commit');
    checkDir = mkdtempSync(join(input.checkParentDir, CHECK_DIR_PREFIX));
    const bundle = join(checkDir, BUNDLE_COPY_NAME);
    const repo = join(checkDir, 'repo.git');
    copyCoordFile(input.bundlePath, bundle);
    bundleCopy = bundle;
    const git = (args: string[], what: string, env: Record<string, string> = {}): Promise<string> =>
      step(input.trustedGit, ['-C', repo, '--no-replace-objects', ...args], input.checkParentDir, { ...NO_REPLACE_ENV, ...env }, what);
    await step(input.trustedGit, ['init', '--quiet', '--bare', repo], input.checkParentDir, NO_REPLACE_ENV, 'git init');
    await git(['fetch', '--quiet', '--no-tags', input.repoUrl, `+${MAIN_REF}:${FRESH_MAIN_REF}`], 'git fetch of main', input.authEnv);
    await git(['fetch', '--quiet', '--no-tags', bundle, `+HEAD:${CANDIDATE_REF}`], 'git fetch of the run\'s commit');
    commit = (await git(['rev-parse', '--verify', `${CANDIDATE_REF}^{commit}`], 'git rev-parse')).trim();
    if (!SHA_PATTERN.test(commit)) throw new StepError('the run\'s commit is not a commit id');
    const base = (await git(['merge-base', FRESH_MAIN_REF, CANDIDATE_REF], 'git merge-base (the run\'s commit shares no history with main)')).trim();
    if (!SHA_PATTERN.test(base)) throw new StepError('the merge base is not a commit id');
    const walked = await git(['log', '--raw', '-z', '--format=', '--no-renames', '--no-abbrev', '-m', `${base}..${commit}`], 'git log of the run\'s commits');
    const net = await git(['diff', '--raw', '-z', '--no-renames', '--no-abbrev', base, commit], 'git diff of the run\'s commits');
    const paths = [...new Set([...parseChangedPaths(walked), ...parseChangedPaths(net)])];
    const matches = deniedMatches(paths, input.deniedPatterns);
    if (matches.length > 0) {
      keep();
      return { kind: 'denied', commit, base, paths, matches };
    }
    const force = input.targetRef !== MAIN_REF ? '+' : '';
    await git(['push', '--quiet', '--no-verify', input.repoUrl, `${force}${commit}:${input.targetRef}`], `git push to ${input.targetRef}`, input.authEnv);
    return { kind: 'pushed', commit, base, paths };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (commit !== undefined) keep();
    return commit === undefined ? { kind: 'failed', message } : { kind: 'failed', message, commit };
  } finally {
    if (checkDir !== undefined) rmSync(checkDir, { recursive: true, force: true });
  }
}
