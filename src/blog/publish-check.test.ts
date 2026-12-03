import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHECK_SLUG, EXIT_FAIL, EXIT_PASS, EXIT_PUBLIC, runPublishCheck } from './publish-check.js';

interface Seen { method: string; url: string; body: unknown; auth: string | null }

function fakeFetch(putStatus: number, getStatus: number, seen: Seen[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    seen.push({ method: init?.method ?? 'GET', url: String(input), body, auth: headers.get('authorization') });
    return new Response(null, { status: init?.method === 'PUT' ? putStatus : getStatus });
  }) as typeof fetch;
}

async function run(putStatus: number, getStatus: number): Promise<{ code: number; seen: Seen[]; lines: string[] }> {
  const seen: Seen[] = [];
  const lines: string[] = [];
  const code = await runPublishCheck({ baseUrl: 'https://kgeng.dev', fetch: fakeFetch(putStatus, getStatus, seen), secret: 'publish-secret', print: (line) => lines.push(line) });
  return { code, seen, lines };
}

test('writes the check post unpublished, then confirms the public read is 404', async () => {
  const { code, seen, lines } = await run(201, 404);
  assert.equal(code, EXIT_PASS);
  assert.deepEqual(seen.map((s) => `${s.method} ${s.url}`), [`PUT https://kgeng.dev/api/cms/posts/${CHECK_SLUG}`, `GET https://kgeng.dev/api/posts/${CHECK_SLUG}`]);
  assert.equal((seen[0]?.body as { published: unknown }).published, false);
  assert.equal(seen[0]?.auth, 'Bearer publish-secret');
  assert.equal(seen[1]?.auth, null);
  assert.ok(lines.every((line) => !line.includes('publish-secret')));
  assert.match(lines.at(-1) ?? '', /^verdict: PASS/);
});

test('a refused write fails without the public read', async () => {
  const { code, seen } = await run(401, 404);
  assert.equal(code, EXIT_FAIL);
  assert.equal(seen.length, 1);
});

test('a visible check post is reported as public', async () => {
  assert.equal((await run(200, 200)).code, EXIT_PUBLIC);
  assert.equal((await run(200, 500)).code, EXIT_FAIL);
});
