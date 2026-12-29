import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { SeedBundle } from '../coordinator/guarded-push.js';
import type { GitRunner } from '../coordinator/worktree.js';
import { JOIN_SUBJECT, joinedCopies } from './join-copies.js';
import { releaseTickets } from './plan.js';

const MAIN_REF = 'refs/heads/main';
export const CANDIDATE_BRANCH_PREFIX = 'bullpen-release/';
const DIR_PREFIX = 'bullpen-release-candidate-';
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const ID_PATTERN = /^[0-9a-f]{8,32}$/;
const MAX_STDERR_CHARS = 300;
const NO_REPLACE_ENV = { GIT_NO_REPLACE_OBJECTS: '1' };
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];
const DEPENDENCY_FILE = /^(?:src|web)\/.+\.(?:[cm]?[jt]sx?)$/;

export interface CandidateGit {
  trustedGit: GitRunner;
  checkParentDir: string;
  repoUrl: string;
  authEnv: Record<string, string>;
  identityEnv: Record<string, string>;
}

export interface CandidateInput extends CandidateGit {
  releaseId: string;
  expectedHead: string;
  base: string;
  held: readonly string[];
  alreadyLive: readonly string[];
}

export interface Candidate {
  bundle: SeedBundle;
  held: string[];
  picked: string[];
  branch: string;
}

export class CandidateRefused extends Error {}

export class MainMoved extends Error {}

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

  async output(args: string[]): Promise<string | undefined> {
    const result = await this.input.trustedGit(['-C', this.repo, '--no-replace-objects', ...NO_HOOKS, ...args], this.input.checkParentDir, NO_REPLACE_ENV);
    return result.code === 0 ? result.stdout.trim() : undefined;
  }

  async tryRun(args: string[], env: Record<string, string> = {}): Promise<boolean> {
    const result = await this.input.trustedGit(['-C', this.repo, '--no-replace-objects', ...NO_HOOKS, ...args], this.input.checkParentDir, { ...NO_REPLACE_ENV, ...env });
    return result.code === 0;
  }
}

async function freshRepo(input: CandidateGit, dir: string, expectedHead: string): Promise<Step> {
  const repo = join(dir, 'repo.git');
  const init = await input.trustedGit(['init', '--quiet', '--bare', repo], input.checkParentDir, NO_REPLACE_ENV);
  if (init.code !== 0) throw new Error(`git init failed (exit ${init.code})`);
  const git = new Step(input, repo);
  await git.run(['fetch', '--quiet', '--no-tags', input.repoUrl, `+${MAIN_REF}:${MAIN_REF}`], 'git fetch of main', input.authEnv);
  const head = await git.run(['rev-parse', '--verify', `${MAIN_REF}^{commit}`], 'git rev-parse of main');
  if (head !== expectedHead) throw new MainMoved(`main moved to ${head} since the review`);
  return git;
}

interface MainCommitInfo {
  sha: string;
  subject: string;
  parents: number;
  files: string[];
}

async function commitsOf(git: Step, base: string): Promise<MainCommitInfo[]> {
  if (!(await git.tryRun(['merge-base', '--is-ancestor', base, MAIN_REF]))) throw new CandidateRefused('the live release is not an ancestor of main');
  const log = await git.run(['log', '--reverse', '--no-renames', '--name-only', '--format=%x1e%H %P%x00%s', `${base}..${MAIN_REF}`], 'git log of main');
  const copies = await joinedCopies((args) => git.run(args, 'git read of the joins'), MAIN_REF);
  return log.split('\x1e').flatMap((record) => {
    const [first = '', ...paths] = record.split('\n');
    const [ids, subject] = first.split('\x00');
    const [sha, ...parents] = (ids ?? '').trim().split(' ');
    const files = paths.map((path) => path.trim()).filter((path) => path !== '');
    return sha === undefined || !SHA_PATTERN.test(sha) || copies.has(sha) ? [] : [{ sha, subject: (subject ?? '').trim(), parents: parents.length, files }];
  });
}

async function pickOne(tree: Step, input: CandidateInput, commit: MainCommitInfo, held: ReadonlySet<string>, heldFiles: Set<string>): Promise<'picked' | 'skipped' | string[]> {
  if (input.alreadyLive.includes(commit.sha) || (commit.parents > 1 && commit.subject === JOIN_SUBJECT)) return 'skipped';
  const tickets = releaseTickets([commit.subject]);
  if (tickets.some((id) => held.has(id))) {
    const inseparable = tickets.filter((id) => !held.has(id));
    commit.files.filter((path) => DEPENDENCY_FILE.test(path)).forEach((path) => heldFiles.add(path));
    return inseparable.length > 0 ? inseparable : 'skipped';
  }
  if (commit.files.some((path) => heldFiles.has(path))) return dependentTickets(commit, tickets, 'changes a file the held work changes');
  if (commit.parents > 1) {
    if (await remergesCleanly(tree, commit)) return 'skipped';
    throw new CandidateRefused(`main carries a merge commit (${commit.sha.slice(0, 12)}) a candidate cannot pick`);
  }
  if (await tree.tryRun(['cherry-pick', '-x', '--allow-empty', '--keep-redundant-commits', commit.sha], input.identityEnv)) return 'picked';
  await tree.tryRun(['cherry-pick', '--abort']);
  return dependentTickets(commit, tickets, 'does not apply without the held work');
}

async function remergesCleanly(tree: Step, commit: MainCommitInfo): Promise<boolean> {
  if (commit.parents !== 2) return false;
  const merged = await tree.output(['merge-tree', '--write-tree', '--no-messages', `${commit.sha}^1`, `${commit.sha}^2`]);
  const own = await tree.output(['rev-parse', '--verify', `${commit.sha}^{tree}`]);
  return merged !== undefined && own !== undefined && SHA_PATTERN.test(merged) && merged === own;
}

function dependentTickets(commit: MainCommitInfo, tickets: string[], why: string): string[] {
  if (tickets.length === 0) throw new CandidateRefused(`${commit.sha.slice(0, 12)} names no ticket and ${why}`);
  return tickets;
}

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

async function pickUntilClean(tree: Step, input: CandidateInput, commits: readonly MainCommitInfo[], held: Set<string>): Promise<string[]> {
  for (;;) {
    const pass = await pickPass(tree, input, commits, held);
    if (!('more' in pass)) return pass.picked;
    pass.more.forEach((id) => held.add(id));
  }
}

export async function buildCandidate(input: CandidateInput): Promise<Candidate> {
  if (!SHA_PATTERN.test(input.base) || !ID_PATTERN.test(input.releaseId) || input.held.length === 0) throw new CandidateRefused('nothing to hold');
  const dir = mkdtempSync(join(input.checkParentDir, DIR_PREFIX));
  try {
    const git = await freshRepo(input, dir, input.expectedHead);
    const commits = await commitsOf(git, input.base);
    const treeDir = join(dir, 'tree');
    await git.run(['worktree', 'add', '--quiet', '--detach', treeDir, input.base], 'git worktree add');
    const tree = new Step(input, treeDir);
    const held = new Set(input.held);
    const picked = await pickUntilClean(tree, input, commits, held);
    if (!commits.some((commit) => picked.includes(commit.sha) && releaseTickets([commit.subject]).length > 0)) throw new CandidateRefused('every ticket on main is held: nothing to release');
    const candidate = await tree.run(['rev-parse', '--verify', 'HEAD^{commit}'], 'git rev-parse of the candidate');
    const branch = `${CANDIDATE_BRANCH_PREFIX}${input.releaseId}`;
    await git.run(['push', '--quiet', '--no-verify', input.repoUrl, `${candidate}:refs/heads/${branch}`], 'git push of the candidate branch', input.authEnv);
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

export async function joinLiveCandidate(input: CandidateGit & { expectedHead: string; candidate: string; branch: string }): Promise<string> {
  if (!SHA_PATTERN.test(input.candidate) || !input.branch.startsWith(CANDIDATE_BRANCH_PREFIX)) throw new Error('not a release candidate');
  const dir = mkdtempSync(join(input.checkParentDir, DIR_PREFIX));
  try {
    const git = await freshRepo(input, dir, input.expectedHead);
    if (await git.tryRun(['merge-base', '--is-ancestor', input.candidate, MAIN_REF])) return input.expectedHead;
    await git.run(['fetch', '--quiet', '--no-tags', input.repoUrl, `+refs/heads/${input.branch}:refs/heads/candidate`], 'git fetch of the candidate', input.authEnv);
    if ((await git.run(['rev-parse', '--verify', 'refs/heads/candidate^{commit}'], 'git rev-parse of the candidate')) !== input.candidate) throw new Error('the candidate branch moved');
    const tree = await git.run(['rev-parse', '--verify', `${MAIN_REF}^{tree}`], 'git rev-parse of main\'s tree');
    const joined = await git.run(['commit-tree', tree, '-p', input.expectedHead, '-p', input.candidate, '-m', JOIN_SUBJECT], 'git commit-tree of the join', input.identityEnv);
    if (!SHA_PATTERN.test(joined)) throw new Error('the join is not a commit id');
    await git.run(['push', '--quiet', '--no-verify', input.repoUrl, `${joined}:${MAIN_REF}`], 'git push of the join to main', input.authEnv);
    await git.tryRun(['push', '--quiet', '--no-verify', input.repoUrl, `:refs/heads/${input.branch}`], input.authEnv);
    return joined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function blameLines(input: CandidateGit & { expectedHead: string; locations: ReadonlyArray<{ path: string; line: number }> }): Promise<Array<string | undefined>> {
  const dir = mkdtempSync(join(input.checkParentDir, DIR_PREFIX));
  try {
    const git = await freshRepo(input, dir, input.expectedHead);
    return await Promise.all(input.locations.map(async ({ path, line }) => {
      const blamed = await git.output(['blame', '--porcelain', '-L', `${line},${line}`, MAIN_REF, '--', path]);
      return blamed?.split(' ')[0];
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
