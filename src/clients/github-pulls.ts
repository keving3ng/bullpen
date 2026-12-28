import { isRecord } from '../errors.js';

const GITHUB_HOST = 'github.com';
const GITHUB_API = 'https://api.github.com';
const GITHUB_TIMEOUT_MS = 15_000;
const SLUG_SEGMENT = /^[A-Za-z0-9_.-]+$/;
const PR_NUMBER = /^[1-9]\d{0,9}$/;
const FAILED_CHECK_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);
const FAILED_STATUS_STATES = new Set(['failure', 'error']);
const CHECK_RUNS_PAGE_SIZE = 100;
const ACTIONS_PAGE_SIZE = 100;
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

export function isPullMergeCommit(raw: unknown, sha: string): boolean {
  if (!Array.isArray(raw)) throw new Error('GitHub commit pulls response is not a list');
  return raw.some((pull) => isRecord(pull)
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

export function failedCheckRuns(raw: unknown): string[] {
  if (!isRecord(raw) || !Array.isArray(raw['check_runs'])) throw new Error('GitHub check-runs response has no check_runs');
  const failed: string[] = [];
  for (const run of raw['check_runs']) {
    if (!isRecord(run)) continue;
    const conclusion = stringAt(run, 'conclusion');
    if (conclusion !== undefined && FAILED_CHECK_CONCLUSIONS.has(conclusion)) failed.push(stringAt(run, 'name') ?? 'check');
  }
  return failed;
}

export function failedStatuses(raw: unknown): string[] {
  if (!isRecord(raw) || !Array.isArray(raw['statuses'])) throw new Error('GitHub status response has no statuses');
  const failed: string[] = [];
  for (const status of raw['statuses']) {
    if (!isRecord(status)) continue;
    const state = stringAt(status, 'state');
    if (state !== undefined && FAILED_STATUS_STATES.has(state)) failed.push(stringAt(status, 'context') ?? 'status');
  }
  return failed;
}

export interface GitHubPullReaderOptions {
  fetch: typeof fetch;
  apiUrl?: string;
}

export function createGitHubPullReader(options: GitHubPullReaderOptions): GitHubPullReader {
  return {
    async readPull(ref, token) {
      return pullViewFromJson(await githubGetter(options, token)(`/repos/${slugText(ref.slug)}/pulls/${ref.number}`));
    },
    async readChecks(slug, sha, token) {
      if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('head sha is not a commit id');
      const get = githubGetter(options, token);
      const runs = await failedRunsOf(get, slug, sha);
      const statuses = failedStatuses(await get(`/repos/${slugText(slug)}/commits/${sha}/status`));
      return { failed: [...runs, ...statuses] };
    },
    async directMainCommits(slug, base, head, token) {
      if (!SHA_PATTERN.test(base) || !SHA_PATTERN.test(head)) throw new Error('main heads are not commit ids');
      const get = githubGetter(options, token);
      const direct: string[] = [];
      let sha: string | undefined = head;
      for (let steps = 0; sha !== base; steps += 1) {
        if (sha === undefined || steps >= MAX_MAIN_WALK) throw new Error(`main's history from ${head} does not reach ${base} within ${MAX_MAIN_WALK} commits`);
        if (!SHA_PATTERN.test(sha)) throw new Error('GitHub returned a parent that is not a commit id');
        const path = `/repos/${slugText(slug)}/commits/${sha}`;
        if (!isPullMergeCommit(await get(`${path}/pulls`), sha)) direct.push(sha);
        sha = firstParentOf(await get(path));
      }
      return direct;
    },
    async openPullUrls(slug, head, token) {
      const listed = await githubGetter(options, token)(`/repos/${slugText(slug)}/pulls?state=open&head=${encodeURIComponent(`${slug.owner}:${head}`)}`);
      if (!Array.isArray(listed)) throw new Error('GitHub pull list is not a list');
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
  async function call(method: 'GET' | 'POST', path: string, token: string, body?: unknown): Promise<{ status: number; json: unknown }> {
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
    const found = await call('GET', `/repos/${slugText(slug)}/pulls${query}`, token);
    if (found.status !== 200 || !Array.isArray(found.json) || found.json.length === 0) {
      throw new Error(`GitHub could not open a pull request for ${head} and lists no open one (HTTP ${found.status})`);
    }
    return openedPullNumber(found.json[0]);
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

class GitHubHttpError extends Error {
  constructor(readonly status: number, path: string) {
    super(`GitHub HTTP ${status} for ${path.split('?')[0]}`);
  }
}

type GitHubGet = (path: string) => Promise<unknown>;

function githubGetter(options: GitHubPullReaderOptions, token: string): GitHubGet {
  const api = options.apiUrl ?? GITHUB_API;
  return async (path) => {
    const response = await options.fetch(`${api}${path}`, {
      method: 'GET',
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'bullpen' },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    if (!response.ok) throw new GitHubHttpError(response.status, path);
    return response.json();
  };
}

function isForbidden(error: unknown): boolean {
  return error instanceof GitHubHttpError && error.status === FORBIDDEN;
}

interface ActionsRun {
  run: Record<string, unknown>;
  jobs: Record<string, unknown>[];
}

function recordsAt(raw: unknown, key: string): Record<string, unknown>[] {
  if (!isRecord(raw) || !Array.isArray(raw[key])) throw new Error(`GitHub Actions response has no ${key}`);
  return raw[key].filter(isRecord);
}

async function actionsRunsOf(get: GitHubGet, slug: RepoSlug, sha: string): Promise<ActionsRun[]> {
  const base = `/repos/${slugText(slug)}/actions/runs`;
  const runs = recordsAt(await get(`${base}?head_sha=${sha}&per_page=${ACTIONS_PAGE_SIZE}`), 'workflow_runs');
  const read: ActionsRun[] = [];
  for (const run of runs) {
    const id = run['id'];
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new Error('GitHub Actions run has no id');
    read.push({ run, jobs: recordsAt(await get(`${base}/${id}/jobs?per_page=${ACTIONS_PAGE_SIZE}`), 'jobs') });
  }
  return read;
}

function failedActionsNames({ run, jobs }: ActionsRun): string[] {
  const failedJobs = failedCheckRuns({ check_runs: jobs });
  return failedJobs.length > 0 ? failedJobs : failedCheckRuns({ check_runs: [run] });
}

async function failedRunsOf(get: GitHubGet, slug: RepoSlug, sha: string): Promise<string[]> {
  try {
    return failedCheckRuns(await get(`/repos/${slugText(slug)}/commits/${sha}/check-runs?per_page=${CHECK_RUNS_PAGE_SIZE}`));
  } catch (error) {
    if (!isForbidden(error)) throw error;
  }
  return (await actionsRunsOf(get, slug, sha)).flatMap(failedActionsNames);
}

async function uiSmokeChecksOf(get: GitHubGet, slug: RepoSlug, sha: string): Promise<Record<string, unknown>[]> {
  try {
    const raw = await get(`/repos/${slugText(slug)}/commits/${sha}/check-runs?check_name=${UI_SMOKE_NAME}&per_page=${CHECK_RUNS_PAGE_SIZE}`);
    return (isRecord(raw) && Array.isArray(raw['check_runs']) ? raw['check_runs'] : []).filter(isRecord);
  } catch (error) {
    if (!isForbidden(error)) throw error;
  }
  return (await actionsRunsOf(get, slug, sha)).flatMap(({ jobs }) => jobs.filter((job) => job['name'] === UI_SMOKE_NAME));
}

const DEPLOYED_STATES: readonly string[] = ['success', 'inactive'];
const DEPLOYMENTS_PAGE_SIZE = 10;

export async function githubDeploymentProblem(options: GitHubPullReaderOptions, slug: RepoSlug, sha: string, token: string): Promise<string | undefined> {
  const get = githubGetter(options, token);
  if (!/^[0-9a-f]{40}$/.test(sha)) return `${sha} is not a full commit`;
  const base = `/repos/${slugText(slug)}/deployments`;
  const deployments = await get(`${base}?sha=${sha}&per_page=${DEPLOYMENTS_PAGE_SIZE}`);
  if (!Array.isArray(deployments) || deployments.length === 0) return `GitHub records no deployment of commit ${sha}`;
  let latest = 'none';
  for (const deployment of deployments) {
    const id = isRecord(deployment) ? deployment['id'] : undefined;
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) continue;
    const statuses = await get(`${base}/${id}/statuses?per_page=1`);
    const state = Array.isArray(statuses) && isRecord(statuses[0]) ? statuses[0]['state'] : undefined;
    if (typeof state === 'string' && DEPLOYED_STATES.includes(state)) return undefined;
    if (typeof state === 'string') latest = state;
  }
  return `GitHub shows no successful deployment of commit ${sha} (latest state: ${latest})`;
}

export const UI_SMOKE_NAME = 'ui-smoke';
const ARTIFACTS_PAGE_SIZE = 100;

export type UiSmokeProof =
  | { kind: 'passed'; after: string; before: string | undefined }
  | { kind: 'pending'; reason: string }
  | { kind: 'failed'; reason: string };

interface ArtifactView {
  url: string;
  headSha: string | undefined;
  headBranch: string | undefined;
}

function artifactsOf(raw: unknown, slug: RepoSlug): ArtifactView[] {
  const list = isRecord(raw) && Array.isArray(raw['artifacts']) ? raw['artifacts'] : [];
  const views: ArtifactView[] = [];
  for (const item of list) {
    if (!isRecord(item) || item['name'] !== UI_SMOKE_NAME || item['expired'] === true) continue;
    const run = isRecord(item['workflow_run']) ? item['workflow_run'] : {};
    const id = item['id'];
    const runId = run['id'];
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || typeof runId !== 'number' || !Number.isSafeInteger(runId)) continue;
    views.push({
      url: `https://github.com/${slugText(slug)}/actions/runs/${runId}/artifacts/${id}`,
      headSha: stringAt(run, 'head_sha')?.toLowerCase(),
      headBranch: stringAt(run, 'head_branch'),
    });
  }
  return views;
}

export async function githubUiSmokeProof(options: GitHubPullReaderOptions, slug: RepoSlug, sha: string, token: string): Promise<UiSmokeProof> {
  if (!SHA_PATTERN.test(sha)) return { kind: 'failed', reason: `${sha} is not a full commit` };
  const get = githubGetter(options, token);
  const checks = await uiSmokeChecksOf(get, slug, sha);
  const newest = checks.reduce<Record<string, unknown> | undefined>((best, check) => (typeof check['id'] === 'number' && (best === undefined || check['id'] > (best['id'] as number)) ? check : best), undefined);
  if (newest === undefined) return { kind: 'pending', reason: `GitHub shows no ${UI_SMOKE_NAME} job for commit ${sha} yet` };
  if (newest['status'] !== 'completed') return { kind: 'pending', reason: `the ${UI_SMOKE_NAME} job for commit ${sha} has not finished` };
  if (newest['conclusion'] !== 'success') return { kind: 'failed', reason: `the ${UI_SMOKE_NAME} job for commit ${sha} did not pass (${String(newest['conclusion'])})` };
  const artifacts = artifactsOf(await get(`/repos/${slugText(slug)}/actions/artifacts?name=${UI_SMOKE_NAME}&per_page=${ARTIFACTS_PAGE_SIZE}`), slug);
  const index = artifacts.findIndex((artifact) => artifact.headSha === sha);
  const after = artifacts[index];
  if (after === undefined) return { kind: 'pending', reason: `GitHub keeps no ${UI_SMOKE_NAME} screenshots for commit ${sha}` };
  const before = artifacts.slice(index + 1).find((artifact) => artifact.headBranch === 'main' && artifact.headSha !== sha);
  return { kind: 'passed', after: after.url, before: before?.url };
}
