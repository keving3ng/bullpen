import { isRecord } from '../errors.js';
import { GITHUB_PAGE_SIZE } from './github-pages.js';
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

export interface NewestCommits {
  own: string[];
  newest: number;
}

function ownCommits(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new Error('GitHub commit list is not a list');
  return raw.flatMap((commit) => (isRecord(commit) && typeof commit['sha'] === 'string' && Array.isArray(commit['parents']) && commit['parents'].length < 2
    ? [commit['sha']] : []));
}

export async function listNewestOwnCommits(fetchFn: typeof fetch, { slug, token, until, path }: CommitQuery): Promise<NewestCommits> {
  const query = new URLSearchParams({ sha: 'main', until, per_page: String(GITHUB_PAGE_SIZE), ...(path === undefined ? {} : { path }) });
  const response = await fetchFn(`${GITHUB_API}/repos/${slugText(slug)}/commits?${query.toString()}`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'bullpen-okr' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`GitHub commit list failed with ${response.status}`);
  const listed: unknown = await response.json();
  return { own: ownCommits(listed), newest: Array.isArray(listed) ? listed.length : 0 };
}
