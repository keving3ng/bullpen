import type { GitHubRequest } from './github-pages.js';

const GITHUB_API = 'https://api.github.com';
const GITHUB_TIMEOUT_MS = 15_000;
const NEXT_PAGE_LINK = /;\s*rel="next"/;

export interface GitHubRequestOptions {
  fetch: typeof fetch;
  apiUrl?: string;
}

export class GitHubHttpError extends Error {
  constructor(readonly status: number, path: string) {
    super(`GitHub HTTP ${status} for ${path.split('?')[0]}`);
  }
}

export function githubRequester(options: GitHubRequestOptions, token: string): GitHubRequest {
  const api = options.apiUrl ?? GITHUB_API;
  return async (path) => {
    const response = await options.fetch(`${api}${path}`, {
      method: 'GET',
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'bullpen' },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    if (!response.ok) throw new GitHubHttpError(response.status, path);
    return response;
  };
}

export async function oneAnswerOf(response: Response, path: string): Promise<unknown> {
  const where = path.split('?')[0] ?? path;
  if (NEXT_PAGE_LINK.test(response.headers.get('link') ?? '')) throw new Error(`GitHub answered ${where} with one page of a longer list; read it with allItems or pagedItems`);
  const body: unknown = await response.json();
  if (Array.isArray(body)) throw new Error(`GitHub answered ${where} with a list; read it with allItems, pagedItems or firstOf`);
  return body;
}

export async function getOne(request: GitHubRequest, path: string): Promise<unknown> {
  return oneAnswerOf(await request(path), path);
}

export async function firstOf(request: GitHubRequest, path: string): Promise<unknown> {
  const separator = path.includes('?') ? '&' : '?';
  const body: unknown = await (await request(`${path}${separator}per_page=1`)).json();
  if (!Array.isArray(body)) throw new Error(`GitHub response for ${path.split('?')[0]} is not a list`);
  return body[0];
}
