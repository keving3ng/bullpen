import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { getBlogPost, insertDraft, setDraftDocId } from './posts.js';
import { approveBlogPost, publishApproved } from './publish.js';
import type { PublishDeps } from './publish.js';

const BASE_URL = 'https://blog.example.test';
const CMS_SECRET = 'cms-admin-secret-value-xyz';
const NOW = new Date('2026-12-02T12:00:00Z');

interface FakeCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  redirect: RequestRedirect | undefined;
}

interface FakeCms {
  calls: FakeCall[];
  fetch: typeof fetch;
}

/** A fake kgeng.dev: PUT /api/cms/posts/<slug> stores the post under the admin bearer; GET /api/posts/<slug> serves it. */
function fakeCms(options: { putStatus?: number; getStatus?: number } = {}): FakeCms {
  const calls: FakeCall[] = [];
  const stored = new Set<string>();
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method: init?.method ?? 'GET', url, headers, body, redirect: init?.redirect });
    const path = new URL(url).pathname;
    if (init?.method === 'PUT' && path.startsWith('/api/cms/posts/')) {
      if (headers['authorization'] !== `Bearer ${CMS_SECRET}`) return new Response('unauthorized', { status: 401 });
      const status = options.putStatus ?? 200;
      if (status === 200) stored.add(path.slice('/api/cms/posts/'.length));
      return new Response('{}', { status });
    }
    if (path.startsWith('/api/posts/')) {
      const found = stored.has(path.slice('/api/posts/'.length));
      return new Response('{}', { status: options.getStatus ?? (found ? 200 : 404) });
    }
    return new Response('not found', { status: 404 });
  };
  return { calls, fetch: fetchFn as typeof fetch };
}

interface Setup {
  db: DatabaseSync;
  redactor: Redactor;
  cms: FakeCms;
  deps: PublishDeps;
  secretReads: number;
}

function setup(cmsOptions: { putStatus?: number; getStatus?: number } = {}, privateTerms: string[] = []): Setup {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const cms = fakeCms(cmsOptions);
  const s: Setup = {
    db,
    redactor,
    cms,
    secretReads: 0,
    deps: {
      db,
      redactor,
      privateTerms,
      baseUrl: BASE_URL,
      fetch: cms.fetch,
      getSecret: async () => {
        s.secretReads += 1;
        redactor.register(CMS_SECRET);
        return CMS_SECRET;
      },
      now: () => NOW,
    },
  };
  return s;
}

function draft(db: DatabaseSync, body = 'A clean post about flaky tests.', slug = 'flaky-tests'): number {
  const id = insertDraft(db, { title: 'Flaky tests', slug, body }, NOW);
  setDraftDocId(db, id, 'DOC-9');
  return id;
}

function approve(s: Setup, id: number): void {
  assert.equal(approveBlogPost(s.db, s.redactor, id, NOW).kind, 'approved');
}

test('publish refuses without /publish or after an edit', async () => {
  const s = setup();
  const id = draft(s.db);
  // No /publish yet: status is draft.
  assert.equal(await publishApproved(s.deps, id), 'refused');
  assert.equal(getBlogPost(s.db, id)?.status, 'draft');
  // Approved, then the body is edited (even with body_sha256 updated to match).
  approve(s, id);
  s.db.prepare("UPDATE blog_posts SET body = 'Edited after approval', body_sha256 = 'x' WHERE id = ?").run(id);
  assert.equal(await publishApproved(s.deps, id), 'refused');
  assert.equal(getBlogPost(s.db, id)?.status, 'approved');
  assert.deepEqual(s.cms.calls, []);
  assert.equal(s.secretReads, 0);
  const refusals = listEvents(s.db, 0, 50).filter((event) => event.kind === 'refused');
  assert.deepEqual(refusals.map((event) => event.payload['reasons']), [['status is draft, not approved'], ['body changed since approval']]);
  // An unknown id is refused too.
  assert.equal(await publishApproved(s.deps, 999), 'refused');
});

test('an approved post is PUT to the CMS, verified with a public GET and marked published', async () => {
  const s = setup();
  const id = draft(s.db);
  approve(s, id);
  assert.equal(await publishApproved(s.deps, id), 'published');
  assert.deepEqual(s.cms.calls.map((call) => [call.method, call.url]), [
    ['PUT', `${BASE_URL}/api/cms/posts/flaky-tests`],
    ['GET', `${BASE_URL}/api/posts/flaky-tests`],
  ]);
  const [put, get] = s.cms.calls;
  assert.deepEqual(put?.body, { title: 'Flaky tests', markdown: 'A clean post about flaky tests.', source: 'bullpen', published: true });
  assert.equal(put?.headers['content-type'], 'application/json');
  assert.equal(put?.redirect, 'error');
  assert.equal(get?.headers['authorization'], undefined);
  const post = getBlogPost(s.db, id);
  assert.equal(post?.status, 'published');
  assert.equal(post?.publishedAt, NOW.toISOString());
  const published = listEvents(s.db, 0, 50).filter((event) => event.kind === 'blog_published');
  assert.deepEqual(published.map((event) => event.payload), [{ blogPostId: id, slug: 'flaky-tests' }]);
  assert.ok(!JSON.stringify(listEvents(s.db, 0, 50)).includes(CMS_SECRET));
  // Published is final: a second call is refused and sends nothing.
  assert.equal(await publishApproved(s.deps, id), 'refused');
  assert.equal(s.cms.calls.length, 2);
});

test('an approved post that now fails checkDraft is refused before anything is sent', async () => {
  const s = setup({}, ['flaky']);
  const id = draft(s.db);
  approve(s, id);
  assert.equal(await publishApproved(s.deps, id), 'refused');
  assert.deepEqual(s.cms.calls, []);
  assert.equal(getBlogPost(s.db, id)?.status, 'approved');
  const refusal = listEvents(s.db, 0, 50).find((event) => event.kind === 'refused');
  assert.deepEqual(refusal?.payload['reasons'], ['private term']);
});

test('a body holding the CMS secret is refused: the check runs after the secret is read', async () => {
  const s = setup();
  const id = draft(s.db, `oops ${CMS_SECRET}`);
  approve(s, id);
  assert.equal(await publishApproved(s.deps, id), 'refused');
  assert.deepEqual(s.cms.calls, []);
});

test('a failed PUT or a non-200 public GET is failed and leaves the post approved', async () => {
  for (const options of [{ putStatus: 500 }, { getStatus: 404 }]) {
    const s = setup(options);
    const id = draft(s.db);
    approve(s, id);
    assert.equal(await publishApproved(s.deps, id), 'failed');
    assert.equal(getBlogPost(s.db, id)?.status, 'approved');
    const error = listEvents(s.db, 0, 50).find((event) => event.kind === 'error');
    assert.equal(error?.payload['stage'], 'blog_publish');
    assert.equal(error?.payload['blogPostId'], id);
    assert.equal(listEvents(s.db, 0, 50).some((event) => event.kind === 'blog_published'), false);
  }
});

test('a network error or a missing CMS secret is failed', async () => {
  const s = setup();
  const id = draft(s.db);
  approve(s, id);
  const throwing: PublishDeps = { ...s.deps, fetch: (async () => { throw new Error('connect refused'); }) as typeof fetch };
  assert.equal(await publishApproved(throwing, id), 'failed');
  const noSecret: PublishDeps = { ...s.deps, getSecret: async () => { throw new Error('secret kgeng-cms-admin-secret: vault_secret_missing'); } };
  assert.equal(await publishApproved(noSecret, id), 'failed');
  assert.equal(getBlogPost(s.db, id)?.status, 'approved');
});

test('approval needs a draft with a review document and binds approved_sha256 to body_sha256', () => {
  const s = setup();
  assert.deepEqual(approveBlogPost(s.db, s.redactor, 7, NOW), { kind: 'missing' });
  const noDoc = insertDraft(s.db, { title: 'No doc', slug: 'no-doc', body: 'body' }, NOW);
  assert.deepEqual(approveBlogPost(s.db, s.redactor, noDoc, NOW), { kind: 'no_document' });
  assert.equal(getBlogPost(s.db, noDoc)?.status, 'draft');
  const id = draft(s.db);
  const approved = approveBlogPost(s.db, s.redactor, id, NOW);
  assert.equal(approved.kind, 'approved');
  const post = getBlogPost(s.db, id);
  assert.equal(post?.approvedSha256, post?.bodySha256);
  assert.equal(post?.approvedAt, NOW.toISOString());
  assert.deepEqual(approveBlogPost(s.db, s.redactor, id, NOW), { kind: 'not_draft', status: 'approved' });
  const answers = listEvents(s.db, 0, 50).filter((event) => event.kind === 'answer');
  assert.deepEqual(answers.map((event) => [event.actor, event.payload]), [['kevin', { command: 'publish', blogPostId: id }]]);
});
