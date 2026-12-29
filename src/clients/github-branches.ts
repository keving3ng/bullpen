import { isRecord } from '../errors.js';
import { allItems } from './github-pages.js';
import { firstOf, oneAnswerOf } from './github-request.js';
import { slugText } from './github-pulls.js';
import type { RepoSlug } from './github-pulls.js';

const GITHUB_API = 'https://api.github.com';
const GITHUB_TIMEOUT_MS = 15_000;
const HTTP_NOT_FOUND = 404;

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
  isProtected(branch: string): Promise<boolean>;
  hasOpenPull(branch: string): Promise<boolean>;
  isContainedIn(base: string, sha: string): Promise<boolean>;
  mergedPulls(branch: string, base: string): Promise<MergedPull[]>;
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
  const checked = (response: Response, path: string): Response => {
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status} for ${root}${path.split('?')[0]}`);
    return response;
  };
  const get = async (path: string): Promise<unknown> => oneAnswerOf(checked(await request(path), path), `${root}${path}`);
  const checkedRequest = async (path: string): Promise<Response> => checked(await request(path), path);
  const getAll = async (path: string): Promise<unknown[]> => allItems(checkedRequest, path);
  const first = async (path: string): Promise<unknown> => firstOf(checkedRequest, path);
  const headFilter = (branch: string): string => encodeURIComponent(`${slug.owner}:${branch}`);
  const branchPath = (branch: string): string => `/branches/${encodeURIComponent(branch)}`;

  return {
    async repo() {
      const raw = await get('');
      return { defaultBranch: textAt(raw, 'default_branch'), archived: isRecord(raw) && raw['archived'] === true };
    },
    async branches() {
      return (await getAll('/branches')).map((raw) => ({ name: textAt(raw, 'name'), sha: textAt(recordAt(raw, 'commit'), 'sha') }));
    },
    async isProtected(branch) {
      const raw = await get(branchPath(branch));
      if (!isRecord(raw) || typeof raw['protected'] !== 'boolean') throw new Error('GitHub branch response does not say whether it is protected');
      if (raw['protected']) return true;
      return (await first(`/rules/branches/${encodeURIComponent(branch)}`)) !== undefined;
    },
    async hasOpenPull(branch) {
      for (const filter of [`head=${headFilter(branch)}`, `base=${encodeURIComponent(branch)}`]) {
        if ((await first(`/pulls?state=open&${filter}`)) !== undefined) return true;
      }
      return false;
    },
    async isContainedIn(base, sha) {
      const path = `/compare/${encodeURIComponent(base)}...${encodeURIComponent(sha)}?per_page=1`;
      const response = await request(path);
      if (response.status === HTTP_NOT_FOUND) return false;
      const raw = await checked(response, path).json();
      if (!isRecord(raw) || typeof raw['ahead_by'] !== 'number') throw new Error('GitHub compare response has no ahead_by');
      return raw['ahead_by'] === 0;
    },
    async mergedPulls(branch, base) {
      const pulls = await getAll(`/pulls?state=closed&head=${headFilter(branch)}&base=${encodeURIComponent(base)}`);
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
      const newestPush = await first(`/activity?ref=${encodeURIComponent(`refs/heads/${branch}`)}`);
      const pushed = newestPush === undefined ? [] : [dateOf(textAt(newestPush, 'timestamp')).getTime()];
      return new Date(Math.max(committed.getTime(), ...pushed));
    },
  };
}
