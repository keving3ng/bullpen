import { isRecord } from '../errors.js';
import { allItems, pagedItems } from './github-pages.js';
import type { GitHubRequest } from './github-pages.js';
import { GitHubHttpError, firstOf, getOne, githubRequester } from './github-request.js';
import type { GitHubRequestOptions } from './github-request.js';

const GITHUB_HOST = 'github.com';
const GITHUB_API = 'https://api.github.com';
const GITHUB_TIMEOUT_MS = 15_000;
const SLUG_SEGMENT = /^[A-Za-z0-9_.-]+$/;
const PR_NUMBER = /^[1-9]\d{0,9}$/;
const FAILED_CHECK_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);
const FAILED_STATUS_STATES = new Set(['failure', 'error']);
const FORBIDDEN = 403;

export interface RepoSlug {
  owner: string;
  repo: string;
}

export interface PullRef {
  slug: RepoSlug;
  number: number;
}

export interface PullView {
  state: 'open' | 'closed';
  merged: boolean;
  mergeCommitSha: string | undefined;
  headRef: string;
  headSha: string;
  headRepo: string | undefined;
  baseRef: string;
  baseRepo: string | undefined;
}

export interface ChecksView {
  failed: string[];
}

export interface GitHubPullReader {
  readPull(ref: PullRef, token: string): Promise<PullView>;
  readChecks(slug: RepoSlug, sha: string, token: string): Promise<ChecksView>;
  directMainCommits(slug: RepoSlug, base: string, head: string, token: string): Promise<string[]>;
  openPullUrls(slug: RepoSlug, head: string, token: string): Promise<string[]>;
}

export const MAX_MAIN_WALK = 50;
const SHA_PATTERN = /^[0-9a-f]{40}$/;

export function firstParentOf(raw: unknown): string | undefined {
  if (!isRecord(raw) || !Array.isArray(raw['parents'])) throw new Error('GitHub commit response has no parents');
  const first: unknown = raw['parents'][0];
  return isRecord(first) ? stringAt(first, 'sha') : undefined;
}

export function isPullMergeCommit(pulls: unknown[], sha: string): boolean {
  return pulls.some((pull) => isRecord(pull)
    && typeof pull['merged_at'] === 'string'
    && stringAt(pull, 'merge_commit_sha') === sha
    && isRecord(pull['base']) && stringAt(pull['base'], 'ref') === 'main');
}

function segmentOk(value: string | undefined): value is string {
  return value !== undefined && value !== '.' && value !== '..' && SLUG_SEGMENT.test(value);
}

export function repoSlugOf(repoUrl: string): RepoSlug | undefined {
  let url: URL;
  try {
    url = new URL(repoUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.hostname !== GITHUB_HOST || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined;
  const parts = url.pathname.replace(/^\//, '').replace(/\/$/, '').split('/');
  if (parts.length !== 2) return undefined;
  const owner = parts[0];
  const repo = parts[1]?.replace(/\.git$/, '');
  if (!segmentOk(owner) || !segmentOk(repo)) return undefined;
  return { owner, repo };
}

function sameSlug(a: RepoSlug, b: RepoSlug): boolean {
  return a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();
}

export function slugText(slug: RepoSlug): string {
  return `${slug.owner}/${slug.repo}`;
}

export function parsePullUrl(prUrl: string, projectRepo: string): PullRef | undefined {
  const projectSlug = repoSlugOf(projectRepo);
  if (projectSlug === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(prUrl.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.hostname !== GITHUB_HOST || url.username !== '' || url.password !== '' || url.search !== '') return undefined;
  const parts = url.pathname.replace(/^\//, '').replace(/\/$/, '').split('/');
  if (parts.length !== 4 || parts[2] !== 'pull') return undefined;
  const [owner, repo, , number] = parts;
  if (!segmentOk(owner) || !segmentOk(repo) || number === undefined || !PR_NUMBER.test(number)) return undefined;
  const slug = { owner, repo };
  if (!sameSlug(slug, projectSlug)) return undefined;
  return { slug: projectSlug, number: Number(number) };
}

export function pullUrlOf(ref: PullRef): string {
  return `https://${GITHUB_HOST}/${slugText(ref.slug)}/pull/${ref.number}`;
}

function stringAt(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function repoFullName(side: unknown): string | undefined {
  if (!isRecord(side) || !isRecord(side['repo'])) return undefined;
  return stringAt(side['repo'], 'full_name');
}

export function pullViewFromJson(raw: unknown): PullView {
  if (!isRecord(raw)) throw new Error('GitHub pull response is not an object');
  const state = stringAt(raw, 'state');
  const head = raw['head'];
  const base = raw['base'];
  if ((state !== 'open' && state !== 'closed') || !isRecord(head) || !isRecord(base)) throw new Error('GitHub pull response is missing state, head or base');
  const headRef = stringAt(head, 'ref');
  const headSha = stringAt(head, 'sha');
  const baseRef = stringAt(base, 'ref');
  if (headRef === undefined || headSha === undefined || baseRef === undefined) throw new Error('GitHub pull response is missing head or base refs');
  return {
    state,
    merged: raw['merged'] === true,
    mergeCommitSha: stringAt(raw, 'merge_commit_sha'),
    headRef,
    headSha,
    headRepo: repoFullName(head),
    baseRef,
    baseRepo: repoFullName(base),
  };
}

export function failedCheckRuns(runs: unknown[]): string[] {
  const failed: string[] = [];
  for (const run of runs) {
    if (!isRecord(run)) continue;
    const conclusion = stringAt(run, 'conclusion');
    if (conclusion !== undefined && FAILED_CHECK_CONCLUSIONS.has(conclusion)) failed.push(stringAt(run, 'name') ?? 'check');
  }
  return failed;
}

export function failedStatuses(statuses: unknown[]): string[] {
  const failed: string[] = [];
  for (const status of statuses) {
    if (!isRecord(status)) continue;
    const state = stringAt(status, 'state');
    if (state !== undefined && FAILED_STATUS_STATES.has(state)) failed.push(stringAt(status, 'context') ?? 'status');
  }
  return failed;
}

export type GitHubPullReaderOptions = GitHubRequestOptions;

export function createGitHubPullReader(options: GitHubPullReaderOptions): GitHubPullReader {
  return {
    async readPull(ref, token) {
      return pullViewFromJson(await getOne(githubRequester(options, token), `/repos/${slugText(ref.slug)}/pulls/${ref.number}`));
    },
    async readChecks(slug, sha, token) {
      if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('head sha is not a commit id');
      const request = githubRequester(options, token);
      const runs = await failedRunsOf(request, slug, sha);
      const statuses = failedStatuses(await allItems(request, `/repos/${slugText(slug)}/commits/${sha}/status`, 'statuses'));
      return { failed: [...runs, ...statuses] };
    },
    async directMainCommits(slug, base, head, token) {
      if (!SHA_PATTERN.test(base) || !SHA_PATTERN.test(head)) throw new Error('main heads are not commit ids');
      const request = githubRequester(options, token);
      const direct: string[] = [];
      let sha: string | undefined = head;
      for (let steps = 0; sha !== base; steps += 1) {
        if (sha === undefined || steps >= MAX_MAIN_WALK) throw new Error(`main's history from ${head} does not reach ${base} within ${MAX_MAIN_WALK} commits`);
        if (!SHA_PATTERN.test(sha)) throw new Error('GitHub returned a parent that is not a commit id');
        const repo = `/repos/${slugText(slug)}`;
        if (!isPullMergeCommit(await allItems(request, `${repo}/commits/${sha}/pulls`), sha)) direct.push(sha);
        sha = firstParentOf(await getOne(request, `${repo}/git/commits/${sha}`));
      }
      return direct;
    },
    async openPullUrls(slug, head, token) {
      const listed = await allItems(githubRequester(options, token), `/repos/${slugText(slug)}/pulls?state=open&head=${encodeURIComponent(`${slug.owner}:${head}`)}`);
      return listed.map((pull) => pullUrlOf({ slug, number: openedPullNumber(pull) }));
    },
  };
}

export interface GitHubPullOpener {
  open(slug: RepoSlug, head: string, title: string, body: string, token: string): Promise<{ url: string }>;
}

const PR_BASE = 'main';
const MAX_PR_TITLE_CHARS = 256;
const MAX_PR_BODY_CHARS = 60_000;
const UNPROCESSABLE = 422;

export function openedPullNumber(raw: unknown): number {
  if (!isRecord(raw)) throw new Error('GitHub pull response is not an object');
  const number = raw['number'];
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) throw new Error('GitHub pull response is missing number');
  return number;
}

export function createGitHubPullOpener(options: GitHubPullReaderOptions): GitHubPullOpener {
  const api = options.apiUrl ?? GITHUB_API;
  async function call(method: 'POST', path: string, token: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    const init: RequestInit = {
      method,
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'bullpen' },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    const response = await options.fetch(`${api}${path}`, init);
    return { status: response.status, json: response.ok ? await response.json() : undefined };
  }
  async function findOpen(slug: RepoSlug, head: string, token: string): Promise<number> {
    const query = `?state=open&base=${PR_BASE}&head=${encodeURIComponent(`${slug.owner}:${head}`)}`;
    let found: unknown;
    try {
      found = await firstOf(githubRequester(options, token), `/repos/${slugText(slug)}/pulls${query}`);
    } catch (error) {
      throw new Error(`GitHub could not open a pull request for ${head} and its open ones could not be listed`, { cause: error });
    }
    if (found === undefined) throw new Error(`GitHub could not open a pull request for ${head} and lists no open one`);
    return openedPullNumber(found);
  }
  return {
    async open(slug, head, title, body, token) {
      if (!SLUG_SEGMENT.test(slug.owner) || !SLUG_SEGMENT.test(slug.repo)) throw new Error('not a repository slug');
      const created = await call('POST', `/repos/${slugText(slug)}/pulls`, token, {
        title: title.slice(0, MAX_PR_TITLE_CHARS), head, base: PR_BASE, body: body.slice(0, MAX_PR_BODY_CHARS),
      });
      let number: number;
      if (created.status === 201) number = openedPullNumber(created.json);
      else if (created.status === UNPROCESSABLE) number = await findOpen(slug, head, token);
      else throw new Error(`GitHub HTTP ${created.status} opening a pull request for ${head}`);
      return { url: pullUrlOf({ slug, number }) };
    },
  };
}

function isForbidden(error: unknown): boolean {
  return error instanceof GitHubHttpError && error.status === FORBIDDEN;
}

interface ActionsRun {
  run: Record<string, unknown>;
  jobs: Record<string, unknown>[];
}

async function actionsRunsOf(request: GitHubRequest, slug: RepoSlug, sha: string): Promise<ActionsRun[]> {
  const base = `/repos/${slugText(slug)}/actions/runs`;
  const runs = (await allItems(request, `${base}?head_sha=${sha}`, 'workflow_runs')).filter(isRecord);
  const read: ActionsRun[] = [];
  for (const run of runs) {
    const id = run['id'];
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new Error('GitHub Actions run has no id');
    read.push({ run, jobs: (await allItems(request, `${base}/${id}/jobs`, 'jobs')).filter(isRecord) });
  }
  return read;
}

function failedActionsNames({ run, jobs }: ActionsRun): string[] {
  const failedJobs = failedCheckRuns(jobs);
  return failedJobs.length > 0 ? failedJobs : failedCheckRuns([run]);
}

async function failedRunsOf(request: GitHubRequest, slug: RepoSlug, sha: string): Promise<string[]> {
  try {
    return failedCheckRuns(await allItems(request, `/repos/${slugText(slug)}/commits/${sha}/check-runs`, 'check_runs'));
  } catch (error) {
    if (!isForbidden(error)) throw error;
  }
  return (await actionsRunsOf(request, slug, sha)).flatMap(failedActionsNames);
}

async function uiSmokeChecksOf(request: GitHubRequest, slug: RepoSlug, sha: string): Promise<Record<string, unknown>[]> {
  try {
    return (await allItems(request, `/repos/${slugText(slug)}/commits/${sha}/check-runs?check_name=${UI_SMOKE_NAME}`, 'check_runs')).filter(isRecord);
  } catch (error) {
    if (!isForbidden(error)) throw error;
  }
  return (await actionsRunsOf(request, slug, sha)).flatMap(({ jobs }) => jobs.filter((job) => job['name'] === UI_SMOKE_NAME));
}

const DEPLOYED_STATES: readonly string[] = ['success', 'inactive'];
const PRODUCTION_ENVIRONMENT = /^(?:production|github-pages|.+ \(production\))$/i;

interface DeploymentView {
  id: number;
  environment: string;
  production: boolean;
}

function deploymentOf(raw: unknown, sha: string): DeploymentView {
  const id = isRecord(raw) ? raw['id'] : undefined;
  if (!isRecord(raw) || typeof id !== 'number' || !Number.isSafeInteger(id)) throw new Error(`a GitHub deployment of commit ${sha} could not be read`);
  const environment = stringAt(raw, 'environment') ?? 'unnamed';
  return { id, environment, production: raw['production_environment'] === true || PRODUCTION_ENVIRONMENT.test(environment) };
}

export async function githubDeploymentProblem(options: GitHubPullReaderOptions, slug: RepoSlug, sha: string, token: string): Promise<string | undefined> {
  const request = githubRequester(options, token);
  if (!SHA_PATTERN.test(sha)) return `${sha} is not a full commit`;
  const base = `/repos/${slugText(slug)}/deployments`;
  const deployments = (await allItems(request, `${base}?sha=${sha}`)).map((raw) => deploymentOf(raw, sha));
  if (deployments.length === 0) return `GitHub records no deployment of commit ${sha}`;
  const production = deployments.filter((deployment) => deployment.production);
  if (production.length === 0) {
    const others = [...new Set(deployments.map(({ environment }) => environment))].join(', ');
    return `GitHub records no production deployment of commit ${sha} (only: ${others})`;
  }
  const newest = Math.max(...production.map(({ id }) => id));
  const status = await firstOf(request, `${base}/${newest}/statuses`);
  const state = (isRecord(status) ? stringAt(status, 'state') : undefined) ?? 'none';
  if (DEPLOYED_STATES.includes(state)) return undefined;
  return `GitHub shows no successful production deployment of commit ${sha} (latest state: ${state})`;
}

export const UI_SMOKE_NAME = 'ui-smoke';

export type UiSmokeProof =
  | { kind: 'passed'; after: string; before: string | undefined }
  | { kind: 'pending'; reason: string }
  | { kind: 'failed'; reason: string };

interface ArtifactView {
  url: string;
  headSha: string | undefined;
  headBranch: string | undefined;
}

function keptArtifactOf(item: unknown, slug: RepoSlug): ArtifactView | undefined {
  if (!isRecord(item) || item['name'] !== UI_SMOKE_NAME || item['expired'] === true) return undefined;
  const run = isRecord(item['workflow_run']) ? item['workflow_run'] : {};
  const id = item['id'];
  const runId = run['id'];
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || typeof runId !== 'number' || !Number.isSafeInteger(runId)) return undefined;
  return {
    url: `https://github.com/${slugText(slug)}/actions/runs/${runId}/artifacts/${id}`,
    headSha: stringAt(run, 'head_sha')?.toLowerCase(),
    headBranch: stringAt(run, 'head_branch'),
  };
}

export async function githubUiSmokeProof(options: GitHubPullReaderOptions, slug: RepoSlug, sha: string, token: string): Promise<UiSmokeProof> {
  if (!SHA_PATTERN.test(sha)) return { kind: 'failed', reason: `${sha} is not a full commit` };
  const request = githubRequester(options, token);
  const checks = await uiSmokeChecksOf(request, slug, sha);
  const newest = checks.reduce<Record<string, unknown> | undefined>((best, check) => (typeof check['id'] === 'number' && (best === undefined || check['id'] > (best['id'] as number)) ? check : best), undefined);
  if (newest === undefined) return { kind: 'pending', reason: `GitHub shows no ${UI_SMOKE_NAME} job for commit ${sha} yet` };
  if (newest['status'] !== 'completed') return { kind: 'pending', reason: `the ${UI_SMOKE_NAME} job for commit ${sha} has not finished` };
  if (newest['conclusion'] !== 'success') return { kind: 'failed', reason: `the ${UI_SMOKE_NAME} job for commit ${sha} did not pass (${String(newest['conclusion'])})` };
  let after: string | undefined;
  for await (const item of pagedItems(request, `/repos/${slugText(slug)}/actions/artifacts?name=${UI_SMOKE_NAME}`, 'artifacts')) {
    const artifact = keptArtifactOf(item, slug);
    if (artifact === undefined) continue;
    if (artifact.headSha === sha) after ??= artifact.url;
    else if (after !== undefined && artifact.headBranch === 'main') return { kind: 'passed', after, before: artifact.url };
  }
  if (after === undefined) return { kind: 'pending', reason: `GitHub keeps no ${UI_SMOKE_NAME} screenshots for commit ${sha}` };
  return { kind: 'passed', after, before: undefined };
}
