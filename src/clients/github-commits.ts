import { isRecord } from '../errors.js';
import { slugText } from './github-pulls.js';
import type { RepoSlug } from './github-pulls.js';

const GITHUB_API = 'https://api.github.com';
const TIMEOUT_MS = 15_000;

export interface CommitQuery {
  slug: RepoSlug;
  token: string;
  until: string;
  path?: string;
}

function ownCommits(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new Error('GitHub commit list is not a list');
  return raw.flatMap((commit) => (isRecord(commit) && typeof commit['sha'] === 'string' && Array.isArray(commit['parents']) && commit['parents'].length < 2
    ? [commit['sha']] : []));
}

export interface CompareQuery {
  slug: RepoSlug;
  token: string;
  base: string;
  head: string;
}

const COMPARE_STATUSES = ['ahead', 'behind', 'diverged', 'identical'] as const;

export interface CommitComparison {
  status: (typeof COMPARE_STATUSES)[number];
  commits: string[];
  complete: boolean;
}

function commitSha(commit: unknown): string {
  if (!isRecord(commit) || typeof commit['sha'] !== 'string') throw new Error('GitHub compare response has a commit with no sha');
  return commit['sha'];
}

function comparisonOf(raw: unknown): CommitComparison {
  if (!isRecord(raw) || !Array.isArray(raw['commits']) || typeof raw['total_commits'] !== 'number') throw new Error('GitHub compare response has no commit list');
  const status = COMPARE_STATUSES.find((known) => known === raw['status']);
  if (status === undefined) throw new Error('GitHub compare response has no known status');
  const commits = raw['commits'].map(commitSha);
  return { status, commits, complete: commits.length >= raw['total_commits'] };
}

async function readGitHub(fetchFn: typeof fetch, path: string, token: string, what: string): Promise<unknown> {
  const response = await fetchFn(`${GITHUB_API}${path}`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'bullpen-okr' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${what} failed with ${response.status}`);
  return response.json();
}

export async function compareCommits(fetchFn: typeof fetch, { slug, token, base, head }: CompareQuery): Promise<CommitComparison> {
  const path = `/repos/${slugText(slug)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
  return comparisonOf(await readGitHub(fetchFn, path, token, 'GitHub commit comparison'));
}

export async function listOwnCommits(fetchFn: typeof fetch, { slug, token, until, path }: CommitQuery): Promise<string[]> {
  const query = new URLSearchParams({ sha: 'main', until, per_page: '100', ...(path === undefined ? {} : { path }) });
  return ownCommits(await readGitHub(fetchFn, `/repos/${slugText(slug)}/commits?${query.toString()}`, token, 'GitHub commit list'));
}
