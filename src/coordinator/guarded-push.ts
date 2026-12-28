import { closeSync, constants, existsSync, fstatSync, mkdtempSync, openSync, readSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { GitIdentity } from '../config.js';
import { RELEASE_TICKET_PREFIX, isRevertSubject } from '../release/plan.js';
import { ticketsNamedBy } from '../selfdeploy/scope-check.js';
import type { ClaimConfirmation } from './claim-lease.js';
import type { ReturnedReview } from './returned-review.js';
import { deniedMatches } from './denied-paths.js';
import { parseRawDiff } from './docs-guard.js';
import { WORK_REF } from './reporter/files.js';
import { isSideBranchRef, sideBranchRefusals, unsafeReturnedChanges, workflowsRunningOnSideBranch } from './side-branch.js';
import type { ReadGit } from './side-branch.js';
import type { GitRunner } from './worktree.js';

const MAIN_REF = 'refs/heads/main';
const FRESH_MAIN_REF = 'refs/remotes/origin/main';
const CANDIDATE_REF = 'refs/heads/candidate';
const CHECK_DIR_PREFIX = 'bullpen-guarded-push-';
const BUNDLE_COPY_NAME = 'candidate.bundle';
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const BUNDLE_HEADER = /^# v[23] git bundle\n/;
const BUNDLE_HEADER_BYTES = 16;
const MAX_STDERR_CHARS = 300;
export const MAX_BUNDLE_BYTES = 512 * 1024 * 1024;
const COPY_CHUNK_BYTES = 1024 * 1024;
const READ_SAFELY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const NO_REPLACE_ENV = { GIT_NO_REPLACE_OBJECTS: '1' };

export interface GuardedPushInput {
  coordGit: GitRunner;
  trustedGit: GitRunner;
  worktreeDir: string;
  bundlePath: string;
  checkParentDir: string;
  repoUrl: string;
  authEnv: Record<string, string>;
  targetRef: string;
  deniedPatterns: readonly string[];
  heldBundlePath?: string;
  returnedBundlePath?: string | undefined;
  returnedOwner?: ReturnedOwner | undefined;
  review?: ReturnedReview | undefined;
  sideBranch?: { pushAuthEnv: () => Promise<Record<string, string>>; lastPushed: string | undefined };
  beforePush?: (push: PushIntent) => void;
  confirmClaim: () => Promise<ClaimConfirmation>;
}

export interface ReturnedOwner {
  ticket: string;
  identity: GitIdentity;
}

export interface PushIntent {
  commit: string;
  base: string;
  count: number;
  branch?: string | undefined;
}

export type GuardedPushOutcome =
  | { kind: 'pushed'; commit: string; base: string; paths: string[] }
  | { kind: 'denied'; commit: string; base: string; paths: string[]; matches: string[] }
  | { kind: 'failed'; message: string; commit?: string }
  | { kind: 'lost_claim' };

export const UNCONFIRMED_CLAIM = 'Workbench did not confirm that Bullpen still holds the ticket claim';

class StepError extends Error {}

async function step(git: GitRunner, args: string[], cwd: string, env: Record<string, string> | undefined, what: string): Promise<string> {
  const result = await git(args, cwd, env);
  if (result.code !== 0) throw new StepError(`${what} failed (exit ${result.code}): ${result.stderr.trim().slice(0, MAX_STDERR_CHARS)}`);
  return result.stdout;
}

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

function refuseNonBundle(path: string): void {
  const header = Buffer.alloc(BUNDLE_HEADER_BYTES);
  const input = openSync(path, READ_SAFELY);
  try {
    readSync(input, header, 0, header.length, null);
  } finally {
    closeSync(input);
  }
  if (!BUNDLE_HEADER.test(header.toString('latin1'))) throw new StepError('the commit bundle is not a git bundle');
}

export function parseChangedPaths(stdout: string): string[] {
  return [...new Set(parseRawDiff(stdout).map((change) => change.path))];
}

const SEED_DIR_PREFIX = 'bullpen-guarded-seed-';
const SEED_BUNDLE_NAME = 'main.bundle';
export const SEED_REPO_NAME = 'repo.git';

export interface SeedInput {
  trustedGit: GitRunner;
  checkParentDir: string;
  repoUrl: string;
  authEnv: Record<string, string>;
}

export interface SeedBundle {
  dir: string;
  bundlePath: string;
  commit: string;
}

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

async function sideBranchLease(git: ReadGit, input: GuardedPushInput, commit: string, lastPushed: string | undefined, env: Record<string, string>): Promise<string> {
  const listed = await git(['ls-remote', input.repoUrl, input.targetRef], `git ls-remote of ${input.targetRef}`, env);
  const found = listed.split('\n').map((line) => line.split('\t')).find(([, ref]) => ref === input.targetRef);
  const current = found?.[0] ?? '';
  if (current !== '' && current !== commit && current !== lastPushed) {
    throw new StepError(`${input.targetRef} is at ${current}, which Bullpen did not push last, so it was left alone; delete or rename that branch to let Bullpen push again`);
  }
  return `--force-with-lease=${input.targetRef}:${current}`;
}

async function refuseForeignCommits(git: ReadGit, range: string, owner: ReturnedOwner | undefined): Promise<void> {
  if (owner === undefined) throw new StepError('returned commits have no ticket to belong to');
  const listed = await git(['log', '-z', '--format=%an%n%ae%n%cn%n%ce%n%s', range], 'git log of the run\'s authors');
  const prefix = owner.ticket.slice(0, owner.ticket.lastIndexOf('-'));
  const { name, email } = owner.identity;
  for (const entry of listed.split('\0').filter((record) => record !== '')) {
    const [authorName, authorEmail, committerName, committerEmail, subject = ''] = entry.split('\n');
    if (authorName !== name || committerName !== name || authorEmail !== email || committerEmail !== email) {
      throw new StepError('a returned commit is not authored and committed with the identity Bullpen gave the run');
    }
    const named = [...new Set([prefix, RELEASE_TICKET_PREFIX].flatMap((each) => ticketsNamedBy(subject, each)))];
    if (named.length !== 1 || named[0] !== owner.ticket) throw new StepError(`a returned commit subject must name ${owner.ticket} and no other ticket`);
  }
}

async function squashedOnto(git: ReadGit, tip: string, base: string, commit: string, owner: ReturnedOwner): Promise<string> {
  const merged = tip === base ? ['rev-parse', '--verify', `${commit}^{tree}`] : ['merge-tree', '--write-tree', tip, commit];
  const tree = (await git(merged, 'git merge of the run\'s commits onto main, which may have moved during the run,')).split('\n')[0]?.trim() ?? '';
  if (!SHA_PATTERN.test(tree)) throw new StepError('the squashed change has no tree id');
  const subjects = (await git(['log', '--format=%s', `${base}..${commit}`], 'git log of the run\'s subjects')).split('\n').filter((line) => line !== '');
  const subject = subjects.find((line) => !isRevertSubject(line)) ?? subjects[0] ?? '';
  const { name, email } = owner.identity;
  const identity = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
  return (await git(['commit-tree', tree, '-p', tip, '-m', subject], 'git commit-tree of the squashed change', identity)).trim();
}

async function reviewedChange(git: ReadGit, input: GuardedPushInput, base: string, commit: string): Promise<{ base: string; commit: string }> {
  const { review, returnedOwner: owner } = input;
  if (review === undefined || owner === undefined) throw new StepError('returned commits reach no branch without a review, and none is set up');
  const tip = (await git(['rev-parse', '--verify', `${FRESH_MAIN_REF}^{commit}`], 'git rev-parse of main')).trim();
  const onto = input.targetRef === MAIN_REF ? tip : base;
  const reviewed = { base: onto, commit: await squashedOnto(git, onto, base, commit, owner) };
  const squashed = await git(['diff', '--raw', '-z', '--no-renames', '--no-abbrev', '--ignore-submodules=none', reviewed.base, reviewed.commit], 'git diff of the squashed change');
  const moved = [...deniedMatches(parseChangedPaths(squashed), input.deniedPatterns), ...unsafeReturnedChanges(parseRawDiff(squashed), input.deniedPatterns)];
  if (moved.length > 0) throw new StepError(`the squashed change touches a path no agent may change: ${moved.join(', ')}`);
  const range = [reviewed.base, reviewed.commit];
  const counts = await git(['diff', '--numstat', '--no-renames', ...range], 'git diff of the change\'s line counts');
  if (counts.split('\n').some((line) => line.startsWith('-\t-\t'))) throw new StepError('the change holds a binary file, which the review cannot read');
  const diff = await git(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', ...range], 'git diff of the change');
  const commits = await git(['log', '--format=%h %s', `${base}..${commit}`], 'git log of the run\'s subjects');
  const refusal = await review({ diff, commits });
  if (refusal !== undefined) throw new StepError(refusal);
  return reviewed;
}

async function refuseUnsafeSidePush(git: ReadGit, paths: readonly string[], revisions: readonly string[]): Promise<void> {
  if (paths.length === 0) throw new StepError('the run committed no change to push');
  const running = await workflowsRunningOnSideBranch(git, revisions);
  if (running.length > 0) throw new StepError(`a workflow could run on a side branch push or pull request: ${running.join(', ')}`);
}

export async function guardedPush(input: GuardedPushInput): Promise<GuardedPushOutcome> {
  let checkDir: string | undefined;
  let commit: string | undefined;
  let bundleCopy: string | undefined;
  const keep = (): void => {
    if (input.heldBundlePath === undefined || bundleCopy === undefined) return;
    try {
      renameSync(bundleCopy, input.heldBundlePath);
    } catch {}
  };
  const side = input.sideBranch;
  if (side !== undefined && !isSideBranchRef(input.targetRef)) return { kind: 'failed', message: `${input.targetRef} is not a side branch Bullpen may push` };
  try {
    const returned = input.returnedBundlePath;
    if (returned === undefined) await step(input.coordGit, ['bundle', 'create', input.bundlePath, 'HEAD'], input.worktreeDir, NO_REPLACE_ENV, 'git bundle of the run\'s commit');
    else if (!existsSync(returned)) throw new StepError('the run returned no commits');
    checkDir = mkdtempSync(join(input.checkParentDir, CHECK_DIR_PREFIX));
    const bundle = join(checkDir, BUNDLE_COPY_NAME);
    const repo = join(checkDir, 'repo.git');
    copyCoordFile(returned ?? input.bundlePath, bundle);
    refuseNonBundle(bundle);
    bundleCopy = bundle;
    const git = (args: string[], what: string, env: Record<string, string> = {}): Promise<string> =>
      step(input.trustedGit, ['-C', repo, '--no-replace-objects', ...args], input.checkParentDir, { ...NO_REPLACE_ENV, ...env }, what);
    await step(input.trustedGit, ['init', '--quiet', '--bare', repo], input.checkParentDir, NO_REPLACE_ENV, 'git init');
    await git(['fetch', '--quiet', '--no-tags', input.repoUrl, `+${MAIN_REF}:${FRESH_MAIN_REF}`], 'git fetch of main', input.authEnv);
    await git(['fetch', '--quiet', '--no-tags', bundle, `+${returned === undefined ? 'HEAD' : WORK_REF}:${CANDIDATE_REF}`], 'git fetch of the run\'s commit');
    commit = (await git(['rev-parse', '--verify', `${CANDIDATE_REF}^{commit}`], 'git rev-parse')).trim();
    if (!SHA_PATTERN.test(commit)) throw new StepError('the run\'s commit is not a commit id');
    let base = (await git(['merge-base', FRESH_MAIN_REF, CANDIDATE_REF], 'git merge-base (the run\'s commit shares no history with main)')).trim();
    if (!SHA_PATTERN.test(base)) throw new StepError('the merge base is not a commit id');
    const walked = await git(['log', '--raw', '-z', '--format=', '--no-renames', '--no-abbrev', '--root', '--ignore-submodules=none', '-m', `${base}..${commit}`], 'git log of the run\'s commits');
    const net = await git(['diff', '--raw', '-z', '--no-renames', '--no-abbrev', '--ignore-submodules=none', base, commit], 'git diff of the run\'s commits');
    const paths = [...new Set([...parseChangedPaths(walked), ...parseChangedPaths(net)])];
    const changes = [...parseRawDiff(walked), ...parseRawDiff(net)];
    const strict = returned === undefined ? [] : unsafeReturnedChanges(changes, input.deniedPatterns);
    const refused = side === undefined ? strict : sideBranchRefusals(changes, input.deniedPatterns);
    const matches = [...new Set([...deniedMatches(paths, input.deniedPatterns), ...refused])];
    if (matches.length > 0) {
      keep();
      return { kind: 'denied', commit, base, paths, matches };
    }
    if (returned !== undefined) await refuseForeignCommits((args, what) => git(args, what), `${base}..${commit}`, input.returnedOwner);
    if (side !== undefined) await refuseUnsafeSidePush((args, what) => git(args, what), paths, [FRESH_MAIN_REF, CANDIDATE_REF]);
    if (returned !== undefined && side === undefined) ({ base, commit } = await reviewedChange((args, what, env) => git(args, what, env), input, base, commit));
    const lease = side === undefined ? [] : [await sideBranchLease(git, input, commit, side.lastPushed, input.authEnv)];
    const pushAuthEnv = side === undefined ? input.authEnv : await side.pushAuthEnv();
    const force = side === undefined && input.targetRef !== MAIN_REF ? '+' : '';
    const claim = await input.confirmClaim();
    if (claim === 'lost') return { kind: 'lost_claim' };
    if (claim === 'unconfirmed') throw new StepError(UNCONFIRMED_CLAIM);
    input.beforePush?.({ commit, base, count: paths.length });
    await git(['push', '--quiet', '--no-verify', '--no-follow-tags', ...lease, input.repoUrl, `${force}${commit}:${input.targetRef}`], `git push to ${input.targetRef}`, pushAuthEnv);
    return { kind: 'pushed', commit, base, paths };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (commit !== undefined) keep();
    return commit === undefined ? { kind: 'failed', message } : { kind: 'failed', message, commit };
  } finally {
    if (checkDir !== undefined) rmSync(checkDir, { recursive: true, force: true });
  }
}
