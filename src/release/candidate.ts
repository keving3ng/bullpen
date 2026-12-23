/**
 * BULLPEN-201 (decision 6): holds a reviewer-blocked change out of a release without touching main's files or history.
 *
 * `buildCandidate` builds a temporary release candidate: the last live (healthy) release with every unreleased main
 * commit cherry-picked on top, oldest first, except the held tickets' commits and their dependents:
 * - a commit that names a held ticket is left out, and every other ticket it names is held with it (inseparable);
 * - a commit that changes a code file (src/ or web/) the held work changes, or no longer applies without it (a cherry-pick conflict), is a
 *   dependent: its tickets are held too and the candidate is rebuilt from the live release, so a ticket never ships in
 *   part. A dependency across files (a call to a function the held work adds elsewhere) is caught by the candidate's own
 *   tests and review, which run on exactly the candidate;
 * - a merge commit is skipped (its parents' commits are picked) only when re-merging its two parents gives exactly its
 *   tree (BULLPEN-325); any other merge, or a commit that names no ticket and conflicts, cannot be held apart: the build throws.
 * The candidate is pushed to its own branch (`bullpen-release/<id>`, never main) so Keg can build it, and bundled with
 * its `main` ref at the candidate, so the release workspace retests and reviews exactly that commit with every gate.
 *
 * `joinLiveCandidate` runs once a candidate is live and main does not carry it yet: main gets one merge commit that keeps main's tree unchanged
 * (`-s ours`) with the candidate as its second parent, so the live release is an ancestor of main again and the next
 * whole-main release has a normal base. No file on main changes and nothing is rewritten; a main that moved refuses.
 *
 * Like guarded-push.ts, every step is Bullpen's own git in a fresh repository it owns, hooks off, never a force push.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { SeedBundle } from '../coordinator/guarded-push.js';
import type { GitRunner } from '../coordinator/worktree.js';
import { releaseTickets } from './plan.js';

const MAIN_REF = 'refs/heads/main';
/** The branch a candidate is pushed to, so Keg can fetch and build it; main is never written by a candidate. */
export const CANDIDATE_BRANCH_PREFIX = 'bullpen-release/';
const DIR_PREFIX = 'bullpen-release-candidate-';
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const ID_PATTERN = /^[0-9a-f]{8,32}$/;
const MAX_STDERR_CHARS = 300;
const NO_REPLACE_ENV = { GIT_NO_REPLACE_OBJECTS: '1' };
/** No hooks, whatever the fetched tree holds. */
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];
/**
 * Code files whose overlap makes a later commit a dependent of held work. Files most tickets touch (docs, the test
 * budget, the lockfile) are left out, so they do not spread a hold to unrelated tickets; they still hold by conflict.
 */
const DEPENDENCY_FILE = /^(?:src|web)\/.+\.(?:[cm]?[jt]sx?)$/;
/** The join commit's subject names no ticket, so it never adds one to a release. */
export const JOIN_SUBJECT = 'Bullpen release: join the live release candidate into main (no file changes)';

export interface CandidateGit {
  /** Git as Bullpen itself (never a coordinator user). */
  trustedGit: GitRunner;
  /** Bullpen-owned dir the fresh repository is created in, and trusted git's cwd. */
  checkParentDir: string;
  repoUrl: string;
  /** Hardened GitHub credential env (buildHardenedGitAuthEnv), for fetches and pushes only. */
  authEnv: Record<string, string>;
  /** Bullpen's commit identity (buildGitIdentityEnv). */
  identityEnv: Record<string, string>;
}

export interface CandidateInput extends CandidateGit {
  /** The release's id: names the candidate's branch. */
  releaseId: string;
  /** The main commit the reviewer saw: anything else on main refuses. */
  expectedHead: string;
  /** The last live release's commit (Keg's base), an ancestor of main. */
  base: string;
  /** The tickets the reviewer held. */
  held: readonly string[];
  /** Main commits a live candidate already carries (picked into it): not picked again. */
  alreadyLive: readonly string[];
}

export interface Candidate {
  /** The candidate's bundle (its `main` ref is the candidate); the caller removes `dir`. */
  bundle: SeedBundle;
  /** Every ticket held out: the blamed ones, inseparable ones and dependents. */
  held: string[];
  /** The main commits the candidate carries (their cherry-picks), oldest first. */
  picked: string[];
  /** The candidate's branch on the repository. */
  branch: string;
}

class Step {
  constructor(
    private readonly input: CandidateGit,
    private readonly repo: string,
  ) {}

  async run(args: string[], what: string, env: Record<string, string> = {}): Promise<string> {
    const result = await this.input.trustedGit(['-C', this.repo, '--no-replace-objects', ...NO_HOOKS, ...args], this.input.checkParentDir, { ...NO_REPLACE_ENV, ...env });
    if (result.code !== 0) throw new Error(`${what} failed (exit ${result.code}): ${result.stderr.trim().slice(0, MAX_STDERR_CHARS)}`);
    return result.stdout.trim();
  }

  /** Stdout of a step that may fail, or undefined when it does. */
  async output(args: string[]): Promise<string | undefined> {
    const result = await this.input.trustedGit(['-C', this.repo, '--no-replace-objects', ...NO_HOOKS, ...args], this.input.checkParentDir, NO_REPLACE_ENV);
    return result.code === 0 ? result.stdout.trim() : undefined;
  }

  async tryRun(args: string[], env: Record<string, string> = {}): Promise<boolean> {
    const result = await this.input.trustedGit(['-C', this.repo, '--no-replace-objects', ...NO_HOOKS, ...args], this.input.checkParentDir, { ...NO_REPLACE_ENV, ...env });
    return result.code === 0;
  }
}

/** A fresh bare repository with main fetched; refuses when main is not `expectedHead`. */
async function freshRepo(input: CandidateGit, dir: string, expectedHead: string): Promise<Step> {
  const repo = join(dir, 'repo.git');
  const init = await input.trustedGit(['init', '--quiet', '--bare', repo], input.checkParentDir, NO_REPLACE_ENV);
  if (init.code !== 0) throw new Error(`git init failed (exit ${init.code})`);
  const git = new Step(input, repo);
  await git.run(['fetch', '--quiet', '--no-tags', input.repoUrl, `+${MAIN_REF}:${MAIN_REF}`], 'git fetch of main', input.authEnv);
  const head = await git.run(['rev-parse', '--verify', `${MAIN_REF}^{commit}`], 'git rev-parse of main');
  if (head !== expectedHead) throw new Error(`main moved to ${head} since the review`);
  return git;
}

interface MainCommitInfo {
  sha: string;
  subject: string;
  parents: number;
  /** The paths the commit changes. */
  files: string[];
}

async function commitsOf(git: Step, base: string): Promise<MainCommitInfo[]> {
  if (!(await git.tryRun(['merge-base', '--is-ancestor', base, MAIN_REF]))) throw new Error('the live release is not an ancestor of main');
  const log = await git.run(['log', '--reverse', '--no-renames', '--name-only', '--format=%x1e%H %P%x00%s', `${base}..${MAIN_REF}`], 'git log of main');
  return log.split('\x1e').flatMap((record) => {
    const [first = '', ...paths] = record.split('\n');
    const [ids, subject] = first.split('\x00');
    const [sha, ...parents] = (ids ?? '').trim().split(' ');
    const files = paths.map((path) => path.trim()).filter((path) => path !== '');
    return sha === undefined || !SHA_PATTERN.test(sha) ? [] : [{ sha, subject: (subject ?? '').trim(), parents: parents.length, files }];
  });
}

/** One commit of a pass: picked, skipped (it names a held ticket only), or the tickets that must be held too. */
async function pickOne(tree: Step, input: CandidateInput, commit: MainCommitInfo, held: ReadonlySet<string>, heldFiles: Set<string>): Promise<'picked' | 'skipped' | string[]> {
  if (input.alreadyLive.includes(commit.sha) || (commit.parents > 1 && commit.subject === JOIN_SUBJECT)) return 'skipped';
  const tickets = releaseTickets([commit.subject]);
  if (tickets.some((id) => held.has(id))) {
    const inseparable = tickets.filter((id) => !held.has(id));
    commit.files.filter((path) => DEPENDENCY_FILE.test(path)).forEach((path) => heldFiles.add(path));
    return inseparable.length > 0 ? inseparable : 'skipped';
  }
  // A dependent: it changes a code file held work changed, so it is held too even when it would apply cleanly.
  if (commit.files.some((path) => heldFiles.has(path))) return dependentTickets(commit, tickets, 'changes a file the held work changes');
  if (commit.parents > 1) {
    // BULLPEN-325: a merge that re-merging its parents reproduces adds nothing of its own; its parents' commits are picked.
    if (await remergesCleanly(tree, commit)) return 'skipped';
    throw new Error(`main carries a merge commit (${commit.sha.slice(0, 12)}) a candidate cannot pick`);
  }
  if (await tree.tryRun(['cherry-pick', '-x', '--allow-empty', '--keep-redundant-commits', commit.sha], input.identityEnv)) return 'picked';
  await tree.tryRun(['cherry-pick', '--abort']);
  return dependentTickets(commit, tickets, 'does not apply without the held work');
}

/**
 * True only for a two-parent merge whose tree is exactly what `merge-tree` of its parents gives: a hand-resolved
 * conflict, a hand edit, an octopus or a merge that no longer re-merges is false, so the build fails closed.
 */
async function remergesCleanly(tree: Step, commit: MainCommitInfo): Promise<boolean> {
  if (commit.parents !== 2) return false;
  const merged = await tree.output(['merge-tree', '--write-tree', '--no-messages', `${commit.sha}^1`, `${commit.sha}^2`]);
  const own = await tree.output(['rev-parse', '--verify', `${commit.sha}^{tree}`]);
  return merged !== undefined && own !== undefined && SHA_PATTERN.test(merged) && merged === own;
}

/** A dependent's tickets, held with the held work; a dependent that names no ticket cannot be held apart. */
function dependentTickets(commit: MainCommitInfo, tickets: string[], why: string): string[] {
  if (tickets.length === 0) throw new Error(`${commit.sha.slice(0, 12)} names no ticket and ${why}`);
  return tickets;
}

/**
 * One pass from the live release: the commits picked, or the tickets that must be held too (a commit naming a held
 * ticket and others, or a commit that conflicts without the held work). Throws when a conflict cannot be pinned on a ticket.
 */
async function pickPass(tree: Step, input: CandidateInput, commits: readonly MainCommitInfo[], held: ReadonlySet<string>): Promise<{ picked: string[] } | { more: string[] }> {
  await tree.run(['reset', '--quiet', '--hard', input.base], 'git reset to the live release');
  const picked: string[] = [];
  const heldFiles = new Set<string>();
  for (const commit of commits) {
    const result = await pickOne(tree, input, commit, held, heldFiles);
    if (Array.isArray(result)) return { more: result };
    if (result === 'picked') picked.push(commit.sha);
  }
  return { picked };
}

/** Passes until one picks cleanly, holding more tickets after each that cannot; the commits picked. */
async function pickUntilClean(tree: Step, input: CandidateInput, commits: readonly MainCommitInfo[], held: Set<string>): Promise<string[]> {
  for (;;) {
    const pass = await pickPass(tree, input, commits, held);
    if (!('more' in pass)) return pass.picked;
    pass.more.forEach((id) => held.add(id));
  }
}

/** Builds, pushes and bundles the candidate. Throws when nothing would ship or a step fails. */
export async function buildCandidate(input: CandidateInput): Promise<Candidate> {
  if (!SHA_PATTERN.test(input.base) || !ID_PATTERN.test(input.releaseId) || input.held.length === 0) throw new Error('nothing to hold');
  const dir = mkdtempSync(join(input.checkParentDir, DIR_PREFIX));
  try {
    const git = await freshRepo(input, dir, input.expectedHead);
    const commits = await commitsOf(git, input.base);
    const treeDir = join(dir, 'tree');
    await git.run(['worktree', 'add', '--quiet', '--detach', treeDir, input.base], 'git worktree add');
    const tree = new Step(input, treeDir);
    const held = new Set(input.held);
    const picked = await pickUntilClean(tree, input, commits, held);
    if (!commits.some((commit) => picked.includes(commit.sha) && releaseTickets([commit.subject]).length > 0)) throw new Error('every ticket on main is held: nothing to release');
    const candidate = await tree.run(['rev-parse', '--verify', 'HEAD^{commit}'], 'git rev-parse of the candidate');
    const branch = `${CANDIDATE_BRANCH_PREFIX}${input.releaseId}`;
    await git.run(['push', '--quiet', '--no-verify', input.repoUrl, `${candidate}:refs/heads/${branch}`], 'git push of the candidate branch', input.authEnv);
    // The workspace clones `main` from the bundle: here, and only here, main is the candidate.
    await git.run(['update-ref', MAIN_REF, candidate], 'git update-ref of the bundle');
    const bundlePath = join(dir, 'main.bundle');
    await git.run(['bundle', 'create', '--quiet', bundlePath, MAIN_REF], 'git bundle of the candidate');
    rmSync(treeDir, { recursive: true, force: true });
    return { bundle: { dir, bundlePath, commit: candidate }, held: [...held], picked, branch };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Joins the live candidate into main with a merge that keeps main's tree (see above); resolves to main's new commit. */
export async function joinLiveCandidate(input: CandidateGit & { expectedHead: string; candidate: string; branch: string }): Promise<string> {
  if (!SHA_PATTERN.test(input.candidate) || !input.branch.startsWith(CANDIDATE_BRANCH_PREFIX)) throw new Error('not a release candidate');
  const dir = mkdtempSync(join(input.checkParentDir, DIR_PREFIX));
  try {
    const git = await freshRepo(input, dir, input.expectedHead);
    // Already joined: main carries the candidate (its branch may be gone).
    if (await git.tryRun(['merge-base', '--is-ancestor', input.candidate, MAIN_REF])) return input.expectedHead;
    await git.run(['fetch', '--quiet', '--no-tags', input.repoUrl, `+refs/heads/${input.branch}:refs/heads/candidate`], 'git fetch of the candidate', input.authEnv);
    if ((await git.run(['rev-parse', '--verify', 'refs/heads/candidate^{commit}'], 'git rev-parse of the candidate')) !== input.candidate) throw new Error('the candidate branch moved');
    const tree = await git.run(['rev-parse', '--verify', `${MAIN_REF}^{tree}`], 'git rev-parse of main\'s tree');
    const joined = await git.run(['commit-tree', tree, '-p', input.expectedHead, '-p', input.candidate, '-m', JOIN_SUBJECT], 'git commit-tree of the join', input.identityEnv);
    if (!SHA_PATTERN.test(joined)) throw new Error('the join is not a commit id');
    await git.run(['push', '--quiet', '--no-verify', input.repoUrl, `${joined}:${MAIN_REF}`], 'git push of the join to main', input.authEnv);
    // The temporary branch is not needed once main carries the candidate; a failed delete leaves it, nothing more.
    await git.tryRun(['push', '--quiet', '--no-verify', input.repoUrl, `:refs/heads/${input.branch}`], input.authEnv);
    return joined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
