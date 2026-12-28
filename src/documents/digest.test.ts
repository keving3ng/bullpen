import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createWorkbenchClient, createWorkbenchDocumentUpdater } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { createDocumentDigest } from './digest.js';
import type { DocumentDigest } from './digest.js';

interface Request {
  call: string;
  body: Record<string, unknown>;
}

interface Setup {
  db: DatabaseSync;
  digest: DocumentDigest;
  requests: Request[];
  patchStatus: number;
}

function setup(): Setup {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), 'bullpen-digest-')), 'bullpen.db'));
  let created = 0;
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const call = `${init?.method} ${new URL(url).pathname}`;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    s.requests.push({ call, body });
    if (init?.method === 'PATCH') {
      const id = new URL(url).pathname.split('/').at(-1);
      return new Response(JSON.stringify({ id, version: Number(body['version']) + 1, revision: 4 }), { status: s.patchStatus });
    }
    if (call.endsWith('/reviews')) {
      const id = new URL(url).pathname.split('/').at(-2);
      return new Response(JSON.stringify({ id, version: Number(body['version']) + 1, revision: body['revision'] }), { status: 200 });
    }
    if (call === 'POST /api/documents') created += 1;
    return new Response(JSON.stringify({ id: `DIGEST-${created}`, version: 1, revision: 1 }), { status: 200 });
  }) as typeof fetch;
  const client = { baseUrl: 'http://wb.test', agent: 'bullpen-proposals', fetch: fetchFn };
  const s: Setup = {
    db, requests: [], patchStatus: 200,
    digest: createDocumentDigest({
      db, redactor: new Redactor(), workbench: createWorkbenchClient(client), update: createWorkbenchDocumentUpdater(client), now: () => new Date('2026-12-25T07:00:00Z'),
    }),
  };
  return s;
}

const calls = (s: Setup): string[] => s.requests.map((request) => request.call);
const errors = (s: Setup): number => listEvents(s.db, 0, 100).filter((event) => event.kind === 'error').length;

test('BULLPEN-299: documents published at the same time go in one digest, updated in place and never sent for review', async () => {
  const s = setup();
  await Promise.all([
    s.digest.add({ docId: 'DOC-1', projectId: 'bullpen', title: 'Daily audit' }),
    s.digest.add({ docId: 'DOC-2', projectId: 'pour', title: 'Notes [x](http://evil.test)\n# Heading' }),
  ]);
  await s.digest.add({ docId: 'DOC-3', projectId: 'bullpen', title: 'Third' });
  assert.deepEqual(calls(s), [
    'POST /api/documents', 'POST /api/documents/DIGEST-1/reviews',
    'PATCH /api/documents/DIGEST-1', 'POST /api/documents/DIGEST-1/reviews',
    'PATCH /api/documents/DIGEST-1', 'POST /api/documents/DIGEST-1/reviews',
  ]);
  const submits = s.requests.filter((request) => request.call.endsWith('/reviews')).map(({ body }) => [body['routine'], body['version'], body['revision']]);
  assert.deepEqual(submits, [[true, 1, 1], [true, 3, 4], [true, 5, 4]]);
  assert.ok(s.requests.every(({ body }) => !('review_reason' in body)), 'BULLPEN-335: a routine submit names no review reason');
  const listed = String(s.requests[4]?.body['content']).split('\n').filter((line) => line.startsWith('- '));
  assert.deepEqual(listed, [
    '- 2026-12-25: Third (DOC-3, project bullpen)',
    '- 2026-12-25: Notes \\[x\\](http://evil.test) # Heading (DOC-2, project pour)',
    '- 2026-12-25: Daily audit (DOC-1, project bullpen)',
  ]);
  assert.equal(errors(s), 0);
});

test('BULLPEN-299: a failed digest update is logged, does not fail the caller and is caught up by the next one; a digest Workbench refuses to update is replaced', async () => {
  const cases: Array<[number, string[]]> = [
    [500, ['PATCH /api/documents/DIGEST-1']],
    [409, ['PATCH /api/documents/DIGEST-1', 'POST /api/documents', 'POST /api/documents/DIGEST-2/reviews']],
    [404, ['PATCH /api/documents/DIGEST-1', 'POST /api/documents', 'POST /api/documents/DIGEST-2/reviews']],
  ];
  for (const [status, expected] of cases) {
    const s = setup();
    await s.digest.add({ docId: 'DOC-1', projectId: 'bullpen', title: 'First' });
    s.patchStatus = status;
    s.requests.length = 0;
    await s.digest.add({ docId: 'DOC-2', projectId: 'bullpen', title: 'Second' });
    assert.deepEqual(calls(s), expected, String(status));
    assert.equal(errors(s), 1, String(status));
    s.patchStatus = 200;
    s.requests.length = 0;
    await s.digest.add({ docId: 'DOC-3', projectId: 'bullpen', title: 'Third' });
    assert.equal(s.requests[0]?.call, `PATCH /api/documents/DIGEST-${status === 500 ? 1 : 2}`, String(status));
    for (const id of ['DOC-1', 'DOC-2', 'DOC-3']) assert.match(String(s.requests[0]?.body['content']), new RegExp(id), `${status} ${id}`);
  }
});

test('BULLPEN-665: a submit moves the document version on, and the next digest update still edits the same document', async () => {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), 'bullpen-digest-')), 'bullpen.db'));
  const documents: Array<{ id: string; version: number; revision: number; content: string }> = [];
  const conflict = (): Response => new Response(JSON.stringify({ error: 'version is stale', code: 'stale_version' }), { status: 409 });
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const [, , , id, action] = new URL(url).pathname.split('/');
    const body = JSON.parse(String(init?.body)) as { version?: number; content?: string };
    if (id === undefined) {
      const created = { id: `DIGEST-${documents.length + 1}`, version: 1, revision: 1, content: String(body.content) };
      documents.push(created);
      return new Response(JSON.stringify(created), { status: 200 });
    }
    const document = documents.find((candidate) => candidate.id === id);
    if (document === undefined) return new Response('{}', { status: 404 });
    if (body.version !== document.version) return conflict();
    document.version += 1;
    if (action !== 'reviews') {
      document.revision += 1;
      document.content = String(body.content);
    }
    return new Response(JSON.stringify(document), { status: 200 });
  }) as typeof fetch;
  const client = { baseUrl: 'http://wb.test', agent: 'bullpen-proposals', fetch: fetchFn };
  const digest = createDocumentDigest({
    db, redactor: new Redactor(), workbench: createWorkbenchClient(client), update: createWorkbenchDocumentUpdater(client), now: () => new Date('2026-12-25T07:00:00Z'),
  });
  await digest.add({ docId: 'DOC-1', projectId: 'bullpen', title: 'First' });
  await digest.add({ docId: 'DOC-2', projectId: 'bullpen', title: 'Second' });
  assert.deepEqual(documents.map((document) => document.id), ['DIGEST-1']);
  assert.match(documents[0]?.content ?? '', /DOC-2/);
});
