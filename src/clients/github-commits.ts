import { isRecord } from '../errors.js';
import { GITHUB_PAGE_SIZE, pagedItems } from './github-pages.js';
import { githubRequester } from './github-request.js';
import { slugText } from './github-pulls.js';
import type { RepoSlug } from './github-pulls.js';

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

function ownCommits(listed: readonly unknown[]): string[] {
  return listed.flatMap((commit) => (isRecord(commit) && typeof commit['sha'] === 'string' && Array.isArray(commit['parents']) && commit['parents'].length < 2
    ? [commit['sha']] : []));
}

export async function listNewestOwnCommits(fetchFn: typeof fetch, { slug, token, until, path }: CommitQuery): Promise<NewestCommits> {
  const query = new URLSearchParams({ sha: 'main', until, ...(path === undefined ? {} : { path }) });
  const listed: unknown[] = [];
  for await (const commit of pagedItems(githubRequester({ fetch: fetchFn }, token), `/repos/${slugText(slug)}/commits?${query.toString()}`)) {
    listed.push(commit);
    if (listed.length === GITHUB_PAGE_SIZE) break;
  }
  return { own: ownCommits(listed), newest: listed.length };
}
