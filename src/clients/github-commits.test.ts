import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listNewestOwnCommits } from './github-commits.js';

test('BULLPEN-775: the newest commits are one page of 100 at most, and the count is the one read', async () => {
  for (const served of [3, 100]) {
    const asked: string[] = [];
    const page = Array.from({ length: served }, (_, index) => ({ sha: `sha${index}`, parents: [{}] }));
    const answer = async (url: string | URL | Request): Promise<Response> => {
      asked.push(new URL(String(url)).searchParams.get('page') ?? 'none');
      return Response.json(page, { headers: served === 100 ? { link: '<https://api.github.com/x?page=2>; rel="next"' } : {} });
    };
    const read = await listNewestOwnCommits(answer, { slug: { owner: 'o', repo: 'r' }, token: 't', until: '2026-12-30T00:00:00Z' });
    assert.deepEqual([read.newest, read.own.length, asked], [served, served, ['1']]);
  }
});
