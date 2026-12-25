/**
 * GitHub's view of a repository's branches, for the housekeeping cleanup of merged branches (BULLPEN-212). Read only:
 * the delete itself is git with a lease on the commit (src/coordinator/delete-branch.ts). The token goes only into
 * the request header; an error names the path and status, never the body.
 */
import { isRecord } from '../errors.js';
import { slugText } from './github-pulls.js';
import type { RepoSlug } from './github-pulls.js';

const GITHUB_API = 'https://api.github.com';
const GITHUB_TIMEOUT_MS = 15_000;
const HTTP_NOT_FOUND = 404;
const PAGE_SIZE = 100;
/** A list longer than this many pages is refused, never cut short. */
const MAX_PAGES = 50;

export interface RepoView {
  defaultBranch: string;
  archived: boolean;
}

export interface BranchHead {
  name: string;
  sha: string;
}

export interface MergedPull {
  headSha: string;
  mergedAt: Date;
}

export interface GitHubBranchReader {
  repo(): Promise<RepoView>;
  branches(): Promise<BranchHead[]>;
  /** Branch protection, or any active ruleset rule that applies to the branch. */
  isProtected(branch: string): Promise<boolean>;
  /** An open pull request from this branch, or into it (deleting its base would close it). */
  hasOpenPull(branch: string): Promise<boolean>;
  /** Whether every commit of `sha` is on `base`. */
  isContainedIn(base: string, sha: string): Promise<boolean>;
  /** The merged pull requests from this branch of the same repository into `base`. */
  mergedPulls(branch: string, base: string): Promise<MergedPull[]>;
  /** The newest of the branch's last push, creation or restore and its last commit. */
  lastActivityAt(branch: string): Promise<Date>;
}

function textAt(record: unknown, key: string): string {
  const value = isRecord(record) ? record[key] : undefined;
  if (typeof value !== 'string' || value === '') throw new Error(`GitHub response is missing ${key}`);
  return value;
}

function recordAt(record: unknown, key: string): Record<string, unknown> {
  const value = isRecord(record) ? record[key] : undefined;
  if (!isRecord(value)) throw new Error(`GitHub response is missing ${key}`);
  return value;
}

function listOf(raw: unknown, what: string): unknown[] {
  if (!Array.isArray(raw)) throw new Error(`GitHub ${what} response is not a list`);
  return raw;
}

function dateOf(text: string): Date {
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw new Error('GitHub returned a date that does not parse');
  return date;
}

export function createGitHubBranchReader(fetchFn: typeof fetch, slug: RepoSlug, token: string): GitHubBranchReader {
  const root = `/repos/${slugText(slug)}`;
  const request = async (path: string): Promise<Response> => fetchFn(`${GITHUB_API}${root}${path}`, {
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'bullpen' },
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
  const bodyOf = async (response: Response, path: string): Promise<unknown> => {
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status} for ${root}${path.split('?')[0]}`);
    return response.json();
  };
  const get = async (path: string): Promise<unknown> => bodyOf(await request(path), path);
  const getAll = async (path: string, what: string): Promise<unknown[]> => {
    const all: unknown[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const items = listOf(await get(`${path}${path.includes('?') ? '&' : '?'}per_page=${PAGE_SIZE}&page=${page}`), what);
      all.push(...items);
      if (items.length < PAGE_SIZE) return all;
    }
    throw new Error(`GitHub lists more than ${MAX_PAGES * PAGE_SIZE} ${what} for ${root}`);
  };
  const headFilter = (branch: string): string => encodeURIComponent(`${slug.owner}:${branch}`);
  const branchPath = (branch: string): string => `/branches/${encodeURIComponent(branch)}`;

  return {
    async repo() {
      const raw = await get('');
      return { defaultBranch: textAt(raw, 'default_branch'), archived: isRecord(raw) && raw['archived'] === true };
    },
    async branches() {
      return (await getAll('/branches', 'branches')).map((raw) => ({ name: textAt(raw, 'name'), sha: textAt(recordAt(raw, 'commit'), 'sha') }));
    },
    async isProtected(branch) {
      const raw = await get(branchPath(branch));
      if (!isRecord(raw) || typeof raw['protected'] !== 'boolean') throw new Error('GitHub branch response does not say whether it is protected');
      if (raw['protected']) return true;
      return listOf(await get(`/rules/branches/${encodeURIComponent(branch)}`), 'branch rules').length > 0;
    },
    async hasOpenPull(branch) {
      for (const filter of [`head=${headFilter(branch)}`, `base=${encodeURIComponent(branch)}`]) {
        if (listOf(await get(`/pulls?state=open&${filter}`), 'open pull requests').length > 0) return true;
      }
      return false;
    },
    async isContainedIn(base, sha) {
      const path = `/compare/${encodeURIComponent(base)}...${encodeURIComponent(sha)}?per_page=1`;
      const response = await request(path);
      // GitHub answers 404 when the two share no history: then nothing of the branch is on the base.
      if (response.status === HTTP_NOT_FOUND) return false;
      const raw = await bodyOf(response, path);
      if (!isRecord(raw) || typeof raw['ahead_by'] !== 'number') throw new Error('GitHub compare response has no ahead_by');
      return raw['ahead_by'] === 0;
    },
    async mergedPulls(branch, base) {
      const pulls = await getAll(`/pulls?state=closed&head=${headFilter(branch)}&base=${encodeURIComponent(base)}`, 'closed pull requests');
      // The filters are checked again here: a filter GitHub ignored must never make an unmerged branch look merged.
      return pulls.flatMap((raw) => {
        const head = recordAt(raw, 'head');
        const fromHere = isRecord(head['repo']) && textAt(head['repo'], 'full_name').toLowerCase() === slugText(slug).toLowerCase();
        const mergedAt = isRecord(raw) ? raw['merged_at'] : undefined;
        if (typeof mergedAt !== 'string' || !fromHere || head['ref'] !== branch || recordAt(raw, 'base')['ref'] !== base) return [];
        return [{ headSha: textAt(head, 'sha'), mergedAt: dateOf(mergedAt) }];
      });
    },
    async lastActivityAt(branch) {
      const raw = await get(branchPath(branch));
      const committed = dateOf(textAt(recordAt(recordAt(recordAt(raw, 'commit'), 'commit'), 'committer'), 'date'));
      const pushes = listOf(await get(`/activity?ref=${encodeURIComponent(`refs/heads/${branch}`)}&per_page=1`), 'activity');
      const pushed = pushes.map((entry) => dateOf(textAt(entry, 'timestamp')).getTime());
      return new Date(Math.max(committed.getTime(), ...pushed));
    },
  };
}
