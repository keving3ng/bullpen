/**
 * GitHub's view of one pull request, for PR-mode projects (BULLPEN-61, src/coordinator/pr-watch.ts).
 * Read with the project's own GitHub token (github_token_secret, else github-token); never logged.
 */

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
  };
}
