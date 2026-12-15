/**
 * GitHub's view of one pull request, for PR-mode projects (BULLPEN-61, src/coordinator/pr-watch.ts).
 * Read with the project's own GitHub token (github_token_secret, else github-token); never logged.
 */

import { isRecord } from '../errors.js';

const GITHUB_HOST = 'github.com';
const GITHUB_API = 'https://api.github.com';
const GITHUB_TIMEOUT_MS = 15_000;
const SLUG_SEGMENT = /^[A-Za-z0-9_.-]+$/;
const PR_NUMBER = /^[1-9]\d{0,9}$/;
/** Check-run conclusions and commit-status states that mean the check failed. */
const FAILED_CHECK_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);
const FAILED_STATUS_STATES = new Set(['failure', 'error']);
const CHECK_RUNS_PAGE_SIZE = 100;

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
  /** The squash/merge commit on main once merged. */
  mergeCommitSha: string | undefined;
  headRef: string;
  headSha: string;
  /** `owner/repo` of the head branch's repository (a fork would differ from the base). */
  headRepo: string | undefined;
  baseRef: string;
  baseRepo: string | undefined;
  /** Whether auto-merge is turned on (GitHub's `auto_merge` is not null). */
  autoMerge: boolean;
}

/** The failing checks on a commit (check runs and commit statuses); empty when none failed (yet). */
export interface ChecksView {
  failed: string[];
}

export interface GitHubPullReader {
  readPull(ref: PullRef, token: string): Promise<PullView>;
  readChecks(slug: RepoSlug, sha: string, token: string): Promise<ChecksView>;
  /**
   * Walks main's first-parent chain from `head` back to `base` and returns the commits that are not the merge
   * commit of a merged pull request into main (so were pushed to main directly). Rejects when GitHub cannot
   * answer or the chain is longer than MAX_MAIN_WALK without reaching `base`.
   */
  directMainCommits(slug: RepoSlug, base: string, head: string, token: string): Promise<string[]>;
  /** BULLPEN-187: the URLs of the open pull requests from `head` (a branch of the same repository). */
  openPullUrls(slug: RepoSlug, head: string, token: string): Promise<string[]>;
}

/** The most first-parent commits walked between main's two heads. */
export const MAX_MAIN_WALK = 50;
const SHA_PATTERN = /^[0-9a-f]{40}$/;

/** First parent of GET .../commits/{sha}; undefined for a root commit. */
export function firstParentOf(raw: unknown): string | undefined {
  if (!isRecord(raw) || !Array.isArray(raw['parents'])) throw new Error('GitHub commit response has no parents');
  const first: unknown = raw['parents'][0];
  return isRecord(first) ? stringAt(first, 'sha') : undefined;
}

/** Whether GET .../commits/{sha}/pulls lists a merged pull request into main whose merge commit is `sha`. */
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

/** `owner/repo` of a `https://github.com/<owner>/<repo>(.git)` URL (case kept); undefined for anything else. */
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

/**
 * The pull request a PR URL names, only when it is `https://github.com/<owner>/<repo>/pull/<n>` of this project's
 * repository (any other repository, host or path is refused: the coordinator's URL is untrusted).
 */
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

/** The canonical URL of a pull request. */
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

/** Parses GET /repos/{o}/{r}/pulls/{n}; throws when a field the watch relies on is missing. */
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
    autoMerge: raw['auto_merge'] !== null && raw['auto_merge'] !== undefined,
  };
}

/** Names the failing check runs (GET .../commits/{sha}/check-runs). */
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

/** Names the failing commit statuses (GET .../commits/{sha}/status). */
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
  /** Default https://api.github.com. */
  apiUrl?: string;
}

export function createGitHubPullReader(options: GitHubPullReaderOptions): GitHubPullReader {
  const api = options.apiUrl ?? GITHUB_API;
  async function get(path: string, token: string): Promise<unknown> {
    const response = await options.fetch(`${api}${path}`, {
      method: 'GET',
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'bullpen' },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    // Never echo the body: an error page could quote request details.
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status} for ${path.split('?')[0]}`);
    return response.json();
  }
  return {
    async readPull(ref, token) {
      return pullViewFromJson(await get(`/repos/${slugText(ref.slug)}/pulls/${ref.number}`, token));
    },
    async readChecks(slug, sha, token) {
      if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('head sha is not a commit id');
      const base = `/repos/${slugText(slug)}/commits/${sha}`;
      const runs = failedCheckRuns(await get(`${base}/check-runs?per_page=${CHECK_RUNS_PAGE_SIZE}`, token));
      const statuses = failedStatuses(await get(`${base}/status`, token));
      return { failed: [...runs, ...statuses] };
    },
    async directMainCommits(slug, base, head, token) {
      if (!SHA_PATTERN.test(base) || !SHA_PATTERN.test(head)) throw new Error('main heads are not commit ids');
      const direct: string[] = [];
      let sha: string | undefined = head;
      for (let steps = 0; sha !== base; steps += 1) {
        if (sha === undefined || steps >= MAX_MAIN_WALK) throw new Error(`main's history from ${head} does not reach ${base} within ${MAX_MAIN_WALK} commits`);
        if (!SHA_PATTERN.test(sha)) throw new Error('GitHub returned a parent that is not a commit id');
        const path = `/repos/${slugText(slug)}/commits/${sha}`;
        if (!isPullMergeCommit(await get(`${path}/pulls`, token), sha)) direct.push(sha);
        sha = firstParentOf(await get(path, token));
      }
      return direct;
    },
    async openPullUrls(slug, head, token) {
      const listed = await get(`/repos/${slugText(slug)}/pulls?state=open&head=${encodeURIComponent(`${slug.owner}:${head}`)}`, token);
      if (!Array.isArray(listed)) throw new Error('GitHub pull list is not a list');
      return listed.map((pull) => pullUrlOf({ slug, number: openedPullFromJson(pull).number }));
    },
  };
}

/**
 * BULLPEN-62: opens a pull request for a project whose coordinator holds no GitHub credential (denied_paths in
 * PR mode), after Bullpen itself pushed the checked branch. Written with the project's own token; never logged.
 */
export interface GitHubPullOpener {
  /**
   * Opens a pull request from `head` (a branch of the same repository) to main, or reuses the open one, and asks
   * GitHub for squash auto-merge. Resolves with the PR URL and, when auto-merge could not be turned on, why
   * (the PR watch then blocks the ticket, since PR mode requires auto-merge). Rejects when no PR could be found or opened.
   */
  open(slug: RepoSlug, head: string, title: string, body: string, token: string): Promise<{ url: string; autoMergeError?: string }>;
}

const PR_BASE = 'main';
const MAX_PR_TITLE_CHARS = 256;
const MAX_PR_BODY_CHARS = 60_000;
/** HTTP status GitHub answers when a pull request for the branch already exists. */
const UNPROCESSABLE = 422;
const ENABLE_AUTO_MERGE = 'mutation($id: ID!) { enablePullRequestAutoMerge(input: {pullRequestId: $id, mergeMethod: SQUASH}) { clientMutationId } }';

/** The number and GraphQL node id of a pull request object (POST or GET .../pulls). */
export function openedPullFromJson(raw: unknown): { number: number; nodeId: string } {
  if (!isRecord(raw)) throw new Error('GitHub pull response is not an object');
  const number = raw['number'];
  const nodeId = stringAt(raw, 'node_id');
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0 || nodeId === undefined || nodeId === '') {
    throw new Error('GitHub pull response is missing number or node_id');
  }
  return { number, nodeId };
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
    // Never echo the body: an error page could quote request details.
    return { status: response.status, json: response.ok ? await response.json() : undefined };
  }
  async function findOpen(slug: RepoSlug, head: string, token: string): Promise<{ number: number; nodeId: string }> {
    const query = `?state=open&base=${PR_BASE}&head=${encodeURIComponent(`${slug.owner}:${head}`)}`;
    const found = await call('GET', `/repos/${slugText(slug)}/pulls${query}`, token);
    if (found.status !== 200 || !Array.isArray(found.json) || found.json.length === 0) {
      throw new Error(`GitHub could not open a pull request for ${head} and lists no open one (HTTP ${found.status})`);
    }
    return openedPullFromJson(found.json[0]);
  }
  return {
    async open(slug, head, title, body, token) {
      if (!SLUG_SEGMENT.test(slug.owner) || !SLUG_SEGMENT.test(slug.repo)) throw new Error('not a repository slug');
      const created = await call('POST', `/repos/${slugText(slug)}/pulls`, token, {
        title: title.slice(0, MAX_PR_TITLE_CHARS), head, base: PR_BASE, body: body.slice(0, MAX_PR_BODY_CHARS),
      });
      let pull: { number: number; nodeId: string };
      if (created.status === 201) pull = openedPullFromJson(created.json);
      else if (created.status === UNPROCESSABLE) pull = await findOpen(slug, head, token);
      else throw new Error(`GitHub HTTP ${created.status} opening a pull request for ${head}`);
      const url = pullUrlOf({ slug, number: pull.number });
      const merge = await call('POST', '/graphql', token, { query: ENABLE_AUTO_MERGE, variables: { id: pull.nodeId } });
      if (merge.status !== 200) return { url, autoMergeError: `GitHub HTTP ${merge.status} turning on auto-merge` };
      const errors = isRecord(merge.json) ? merge.json['errors'] : undefined;
      if (Array.isArray(errors) && errors.length > 0) {
        const first = isRecord(errors[0]) ? stringAt(errors[0], 'message') : undefined;
        return { url, autoMergeError: `GitHub refused auto-merge: ${(first ?? 'unknown error').slice(0, 200)}` };
      }
      return { url };
    },
  };
}

/** A GET of GitHub's REST API with `token`; a refusal throws with the path only, never the body. */
function githubGetter(options: GitHubPullReaderOptions, token: string): (path: string) => Promise<unknown> {
  const api = options.apiUrl ?? GITHUB_API;
  return async (path) => {
    const response = await options.fetch(`${api}${path}`, {
      method: 'GET',
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'bullpen' },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status} for ${path.split('?')[0]}`);
    return response.json();
  };
}

/** Deployment status states that mean the commit was deployed (`inactive`: deployed, then replaced by a newer one). */
const DEPLOYED_STATES: readonly string[] = ['success', 'inactive'];
const DEPLOYMENTS_PAGE_SIZE = 10;

/**
 * BULLPEN-90: why GitHub does not show `sha` deployed (GET .../deployments?sha=, then each deployment's newest status),
 * or undefined when one of its deployments succeeded. GitHub Pages and most CI deploy actions record deployments.
 */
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

/** BULLPEN-134: the CI job (and its artifact) that photographs every route of a project, vivisualizer's `ui-smoke` (VIVI-96). */
export const UI_SMOKE_NAME = 'ui-smoke';
const ARTIFACTS_PAGE_SIZE = 100;

/** What GitHub shows of a commit's ui-smoke screenshots: links to the commit's artifact and to main's one before it. */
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

/**
 * BULLPEN-134: the commit's `ui-smoke` check run must have completed with `success`, and its `ui-smoke` artifact
 * (screenshots and report.json) must still be kept. Before: the newest unexpired artifact of another main commit
 * listed after it (GitHub lists artifacts newest first). Read with the project's own token (needs Actions read).
 */
export async function githubUiSmokeProof(options: GitHubPullReaderOptions, slug: RepoSlug, sha: string, token: string): Promise<UiSmokeProof> {
  if (!SHA_PATTERN.test(sha)) return { kind: 'failed', reason: `${sha} is not a full commit` };
  const get = githubGetter(options, token);
  const runs = await get(`/repos/${slugText(slug)}/commits/${sha}/check-runs?check_name=${UI_SMOKE_NAME}&per_page=${CHECK_RUNS_PAGE_SIZE}`);
  const checks = (isRecord(runs) && Array.isArray(runs['check_runs']) ? runs['check_runs'] : []).filter(isRecord);
  // The newest run (highest id) decides: a failed re-run is not hidden by an older pass.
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
