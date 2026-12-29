import { isRecord } from '../errors.js';

export const GITHUB_PAGE_SIZE = 100;
const MAX_PAGES = 50;
const NEXT_PAGE_LINK = /;\s*rel="next"/;

export type GitHubRequest = (path: string) => Promise<Response>;

function itemsOf(raw: unknown, key: string | undefined, where: string): unknown[] {
  const items = key === undefined ? raw : isRecord(raw) ? raw[key] : undefined;
  if (Array.isArray(items)) return items;
  throw new Error(key === undefined ? `GitHub response for ${where} is not a list` : `GitHub response for ${where} has no ${key}`);
}

export async function* pagedItems(request: GitHubRequest, path: string, key?: string): AsyncGenerator<unknown, void, undefined> {
  const where = path.split('?')[0] ?? path;
  const separator = path.includes('?') ? '&' : '?';
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const response = await request(`${path}${separator}per_page=${GITHUB_PAGE_SIZE}&page=${page}`);
    const items = itemsOf(await response.json(), key, where);
    yield* items;
    if (items.length < GITHUB_PAGE_SIZE && !NEXT_PAGE_LINK.test(response.headers.get('link') ?? '')) return;
  }
  throw new Error(`GitHub lists more for ${where} than the ${MAX_PAGES} pages Bullpen reads`);
}

export async function allItems(request: GitHubRequest, path: string, key?: string): Promise<unknown[]> {
  const items: unknown[] = [];
  for await (const item of pagedItems(request, path, key)) items.push(item);
  return items;
}
