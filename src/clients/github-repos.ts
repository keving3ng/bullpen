import { isRecord } from '../errors.js';
import type { RepoSlug } from './github-pulls.js';
import { oneAnswerOf } from './github-request.js';

const GITHUB_REPOS_API = 'https://api.github.com/repos';
const GITHUB_TIMEOUT_MS = 15_000;
const HTTP_NOT_FOUND = 404;

export interface RepoReach {
  push: boolean;
  defaultBranch: string | undefined;
  fullName: string | undefined;
}

export async function readRepoReach(fetchFn: typeof fetch, slug: RepoSlug, token: string): Promise<RepoReach> {
  const response = await fetchFn(`${GITHUB_REPOS_API}/${slug.owner}/${slug.repo}`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'bullpen-project-sync' },
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
  if (response.status === HTTP_NOT_FOUND) return { push: false, defaultBranch: undefined, fullName: undefined };
  if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status} for ${slug.owner}/${slug.repo}`);
  const body = await oneAnswerOf(response, `/repos/${slug.owner}/${slug.repo}`);
  const permissions = isRecord(body) ? body['permissions'] : undefined;
  const branch = isRecord(body) ? body['default_branch'] : undefined;
  const fullName = isRecord(body) ? body['full_name'] : undefined;
  return {
    push: isRecord(permissions) && permissions['push'] === true,
    defaultBranch: typeof branch === 'string' ? branch : undefined,
    fullName: typeof fullName === 'string' ? fullName.toLowerCase() : undefined,
  };
}
