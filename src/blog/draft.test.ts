import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { McpSdkServerConfigWithInstance, Options, SDKMessage, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { ensureTranscriptsDir } from '../audit/transcripts.js';
import type { WorkbenchClient } from '../clients/workbench.js';
import type { QueryFn } from '../leon/agent.js';
import type { MemoryReader } from '../leon/tools-memory.js';
import type { Notice } from '../messaging/notifier.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import type { Job } from '../store/jobs.js';
import { Redactor } from '../store/redact.js';
import type { PacerDecision } from '../usage/pacer.js';
import { BLOG_MCP_SERVER, BLOG_MODEL, BLOG_TOOL_NAMES, createBlogRunner, runBlogDraft } from './draft.js';
import type { BlogDraftDeps } from './draft.js';
import { getBlogPost, insertDraft } from './posts.js';

const SECRET = 'sk-ant-oat-blog-secret-value';
const EXPECTED_TOOLS = ['blog_sources', 'audit_events', 'audit_runs', 'audit_transcript', 'audit_memory_list', 'audit_memory_read', 'submit_draft'];
const CLEAN_DRAFT = { title: 'What a flaky test taught Bullpen', slug: 'flaky-test-lessons', markdown: '# Flaky tests\n\nCoordinators retried twice, then asked Kevin.' };

type ToolResult = Awaited<ReturnType<SdkMcpToolDefinition['handler']>>;

interface WbCall {
  method: string;
  args: unknown[];
}

function recordingWorkbench(calls: WbCall[]): WorkbenchClient {
  const handler: ProxyHandler<object> = {
    get: (_target, property) => async (...args: unknown[]) => {
      calls.push({ method: String(property), args });
      if (property === 'createDocument') return { id: 'DOC-7', version: 1, revision: 1 };
      return undefined;
    },
  };
  return new Proxy({}, handler) as WorkbenchClient;
}

const MEMORY: MemoryReader = {
  list: async () => [{ name: 'notes.md', bytes: 5, modified: '2026-12-01T00:00:00.000Z' }],
  read: async () => 'remember this',
};

function textOf(result: ToolResult): string {
  const first = result.content[0];
  return first !== undefined && first.type === 'text' ? first.text : '';
}

interface Capture {
  options: Options[];
  tools: SdkMcpToolDefinition[];
  outputs: Map<string, ToolResult>;
}

function newCapture(): Capture {
  return { options: [], tools: [], outputs: new Map() };
}

function scriptedQuery(capture: Capture, calls: Array<[string, unknown]>): QueryFn {
  return (params) => {
    capture.options.push(params.options ?? {});
    return (async function* (): AsyncGenerator<SDKMessage> {
      for (const [name, input] of calls) {
        const tool = capture.tools.find((candidate) => candidate.name === name);
        assert.ok(tool, `tool ${name} not registered`);
        capture.outputs.set(name, await tool.handler(input as Record<string, unknown>, {}));
      }
      yield { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'blog' } as unknown as SDKMessage;
    })();
  };
}

function capturingServer(capture: Capture): (tools: SdkMcpToolDefinition[]) => McpSdkServerConfigWithInstance {
  return (tools) => {
    capture.tools = tools;
    return createSdkMcpServer({ name: BLOG_MCP_SERVER, version: '1.0.0', tools });
  };
}

interface Setup {
  db: DatabaseSync;
  redactor: Redactor;
  notices: Notice[];
  wbCalls: WbCall[];
  deps: (query: QueryFn, capture: Capture) => BlogDraftDeps;
}

function setup(privateTerms: string[] = []): Setup {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  redactor.register(SECRET);
  const transcriptsDir = join(mkdtempSync(join(tmpdir(), 'bullpen-blog-')), 'transcripts');
  ensureTranscriptsDir(transcriptsDir);
  const notices: Notice[] = [];
  const wbCalls: WbCall[] = [];
  return {
    db,
    redactor,
    notices,
    wbCalls,
    deps: (query, capture) => ({
      query,
      db,
      redactor,
      workbench: recordingWorkbench(wbCalls),
      notifier: { notify: async (notice: Notice) => { notices.push(notice); return 'sent'; } },
      transcriptsDir,
      memory: MEMORY,
      privateTerms,
      now: () => new Date('2026-12-02T12:00:00Z'),
      buildServer: capturingServer(capture),
    }),
  };
}

function blogRows(db: DatabaseSync): unknown[] {
  return db.prepare('SELECT * FROM blog_posts').all();
}

test('a clean draft is stored, filed as a proposal and announced with the exact approval request', async () => {
  const s = setup();
  const capture = newCapture();
  const query = scriptedQuery(capture, [['blog_sources', {}], ['submit_draft', CLEAN_DRAFT]]);
  const id = await runBlogDraft(s.deps(query, capture));
  assert.equal(typeof id, 'number');
  const post = getBlogPost(s.db, id ?? -1);
  assert.equal(post?.status, 'draft');
  assert.equal(post?.title, CLEAN_DRAFT.title);
  assert.equal(post?.body, CLEAN_DRAFT.markdown);
  assert.equal(post?.docId, 'DOC-7');
  assert.equal(post?.approvedSha256, undefined);
  assert.deepEqual(s.wbCalls.map((call) => call.method), ['createDocument', 'submitDocument']);
  const created = s.wbCalls[0]?.args[0] as Record<string, unknown>;
  assert.equal(created['projectId'], 'bullpen');
  assert.equal(created['kind'], 'proposal');
  assert.ok(String(created['content']).includes(CLEAN_DRAFT.markdown));
  assert.deepEqual(s.notices, [{
    kind: 'approval_request',
    text: `Blog draft #${id} "What a flaky test taught Bullpen" is ready: DOC-7. Reply /publish ${id} to publish it on kgeng.dev.`,
    ref: `blog-${id}`,
  }]);
  assert.equal(listEvents(s.db, 0, 50).filter((event) => event.kind === 'blog_draft').length, 1);
  // Options: a fresh, tool-limited, unsaved session.
  const options = capture.options[0];
  assert.deepEqual([options?.model, options?.effort], [BLOG_MODEL.model, BLOG_MODEL.effort]);
  assert.deepEqual(options?.allowedTools, EXPECTED_TOOLS.map((name) => `mcp__bullpen-blog__${name}`));
  assert.deepEqual(options?.tools, []);
  assert.deepEqual(options?.settingSources, []);
  assert.equal(options?.persistSession, false);
  assert.equal(options?.resume, undefined);
  assert.match(textOf(capture.outputs.get('blog_sources') ?? { content: [] }), /^<untrusted source="events">/);
});

test('rejected draft not stored', async () => {
  for (const markdown of ['Bullpen lives on 192.0.2.10.', 'Docs at wiki.keglab.dev', `token ${SECRET}`, 'Ask kevin@example.com', 'Work for Acme went well']) {
    const s = setup(['acme']);
    const capture = newCapture();
    const query = scriptedQuery(capture, [['submit_draft', { ...CLEAN_DRAFT, markdown }]]);
    assert.equal(await runBlogDraft(s.deps(query, capture)), undefined, markdown);
    assert.deepEqual(blogRows(s.db), [], markdown);
    assert.deepEqual(s.wbCalls, []);
    assert.deepEqual(s.notices, []);
    const rejected = listEvents(s.db, 0, 50).filter((event) => event.kind === 'blog_rejected');
    assert.equal(rejected.length, 1, markdown);
    // Only category names are logged: never the matched text.
    const logged = JSON.stringify(listEvents(s.db, 0, 50));
    for (const fragment of ['192.0.2.10', 'wiki.keglab', 'kevin@example.com', 'Acme', SECRET]) assert.ok(!logged.includes(fragment), fragment);
  }
});

test('a private title is rejected too', async () => {
  const s = setup();
  const capture = newCapture();
  const query = scriptedQuery(capture, [['submit_draft', { ...CLEAN_DRAFT, title: 'Notes from Jonas' }]]);
  assert.equal(await runBlogDraft(s.deps(query, capture)), undefined);
  assert.deepEqual(blogRows(s.db), []);
});

test('submit_draft enforces the limits, a once-only submit and an unused slug', async () => {
  const s = setup();
  insertDraft(s.db, { title: 'Old', slug: 'taken-slug', body: 'old' }, new Date());
  const capture = newCapture();
  const query = scriptedQuery(capture, [['blog_sources', {}]]);
  await runBlogDraft(s.deps(query, capture));
  // The query has ended: tools refuse.
  const submit = capture.tools.find((tool) => tool.name === 'submit_draft');
  assert.ok(submit);
  assert.equal((await submit.handler(CLEAN_DRAFT, {})).isError, true);

  const bad: Array<Record<string, unknown>> = [
    { ...CLEAN_DRAFT, title: 'x'.repeat(101) },
    { ...CLEAN_DRAFT, title: 'two\nlines' },
    { ...CLEAN_DRAFT, slug: 'Bad_Slug' },
    { ...CLEAN_DRAFT, slug: 'ab' },
    { ...CLEAN_DRAFT, slug: 'a'.repeat(81) },
    { ...CLEAN_DRAFT, markdown: 'x'.repeat(20_001) },
    { ...CLEAN_DRAFT, slug: 'taken-slug' },
  ];
  const second = newCapture();
  const calls: Array<[string, unknown]> = bad.map((input) => ['submit_draft', input]);
  let index = 0;
  const query2: QueryFn = (params) => {
    second.options.push(params.options ?? {});
    return (async function* (): AsyncGenerator<SDKMessage> {
      for (const [, input] of calls) {
        const tool = second.tools.find((candidate) => candidate.name === 'submit_draft');
        assert.ok(tool);
        const result = await tool.handler(input as Record<string, unknown>, {});
        assert.equal(result.isError, true, `bad input ${index} accepted`);
        index += 1;
      }
      const tool = second.tools.find((candidate) => candidate.name === 'submit_draft');
      assert.ok(tool);
      assert.equal((await tool.handler(CLEAN_DRAFT, {})).isError, undefined);
      assert.equal((await tool.handler({ ...CLEAN_DRAFT, slug: 'another-one' }, {})).isError, true);
      yield { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'blog' } as unknown as SDKMessage;
    })();
  };
  const id = await runBlogDraft(s.deps(query2, second));
  assert.equal(getBlogPost(s.db, id ?? -1)?.slug, CLEAN_DRAFT.slug);
});

test('no agent tool sets approved', async () => {
  const s = setup();
  const capture = newCapture();
  const query = scriptedQuery(capture, [
    ['blog_sources', {}],
    ['audit_events', {}],
    ['audit_runs', {}],
    ['audit_memory_list', { area: 'shared' }],
    ['audit_memory_read', { area: 'shared', name: 'notes.md' }],
    ['submit_draft', CLEAN_DRAFT],
  ]);
  const id = await runBlogDraft(s.deps(query, capture));
  // Exactly the blog tools, none of which names approval or publishing.
  assert.deepEqual(capture.tools.map((tool) => tool.name), EXPECTED_TOOLS);
  assert.deepEqual([...BLOG_TOOL_NAMES], EXPECTED_TOOLS);
  assert.deepEqual(capture.tools.map((tool) => tool.name).filter((name) => /approv|publish|status/i.test(name)), []);
  for (const tool of capture.tools) {
    assert.deepEqual(Object.keys(tool.inputSchema).filter((key) => /approv|publish|status|sha/i.test(key)), [], tool.name);
  }
  // Calling every tool left the post a draft with no approval hash.
  const post = getBlogPost(s.db, id ?? -1);
  assert.equal(post?.status, 'draft');
  assert.equal(post?.approvedSha256, undefined);
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM blog_posts WHERE status IN ('approved','published') OR approved_sha256 IS NOT NULL").get()?.['n'], 0);
  // The drafting module never imports or runs an approval or publish path.
  const source = readFileSync(fileURLToPath(new URL('./draft.js', import.meta.url)), 'utf8');
  for (const forbidden of ['markApproved', 'markPublished', 'approveBlogPost', 'publishApproved', 'publish.js', 'approved_sha256', "'approved'", "'published'"]) {
    assert.ok(!source.includes(forbidden), `draft.js mentions ${forbidden}`);
  }
});

test('a query failure before submit throws; nothing submitted and no failure returns undefined', async () => {
  const s = setup();
  const capture = newCapture();
  const failing: QueryFn = (params) => {
    capture.options.push(params.options ?? {});
    return (async function* (): AsyncGenerator<SDKMessage> {
      yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['boom'], session_id: 'blog' } as unknown as SDKMessage;
    })();
  };
  await assert.rejects(runBlogDraft(s.deps(failing, capture)), /blog draft query failed/);
  const quiet = scriptedQuery(capture, []);
  assert.equal(await runBlogDraft(s.deps(quiet, capture)), undefined);
  assert.deepEqual(blogRows(s.db), []);
});

const JOB: Job = {
  id: 1, name: 'blog-draft', kind: 'blog', schedule: 'days sun 10:00', prompt: '', delivery: 'none', active: true, directiveId: undefined, lastFireAt: undefined,
};

test('the blog runner asks the pacer first and skips on a denial', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  let drafts = 0;
  const runner = (decision: PacerDecision) => createBlogRunner({
    db,
    redactor,
    pacer: { admit: async () => decision },
    activeRuns: () => 0,
    draft: async () => { drafts += 1; return undefined; },
  });
  const fireAt = new Date('2026-12-06T15:00:00Z');
  assert.equal(await runner({ allow: false, band: 'daytime', reason: 'daytime_reserve', retryAt: undefined })(JOB, fireAt), 'skipped');
  assert.equal(drafts, 0);
  const skipped = listEvents(db, 0, 10).find((event) => event.kind === 'job_skipped');
  assert.deepEqual(skipped?.payload, { job: 'blog-draft', fireAt: fireAt.toISOString(), reason: 'pacer_denied' });
  assert.equal(await runner({ allow: true, band: 'daytime' })(JOB, fireAt), 'ok');
  assert.equal(drafts, 1);
});
