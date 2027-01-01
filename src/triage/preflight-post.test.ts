import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createWorkbenchPreflightPoster } from '../clients/workbench.js';
import type { WorkbenchTaskDetail } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { deleteHold, upsertHold } from '../store/holds.js';
import { Redactor } from '../store/redact.js';
import { quietRetries } from '../quiet-retries.js';
import { createWorkbenchOutbox } from '../workbench-outbox.js';
import { capabilityFingerprint, CAPABILITY_STALE_MS } from './capability-ledger.js';
import type { CapabilityConfig } from './capability-ledger.js';
import { connectPreflightPosts } from './preflight-post.js';
import { sweepOnly } from './runner.js';

const START = Date.parse('2026-12-28T12:00:00.000Z');
const HALF_HOUR_MS = 1_800_000;
const RECORD = '/api/preflight';
const INVALIDATE = '/api/preflight/invalidate';
const POUR: ProjectConfig = { name: 'pour', kind: 'code', workbenchProject: 'pour', repo: 'https://github.com/kev/private-repo-name.git', testCommand: ['npm', 'test'], deploy: { kind: 'none' } };

type Post = [string, Record<string, unknown>];

function task(id: string, overrides: Partial<WorkbenchTaskDetail> = {}): WorkbenchTaskDetail {
  return {
    id, projectId: 'pour', title: 'a ticket', description: 'Tidy the list.', acceptance: 'tidy', status: 'ready', version: 3, labels: [], priority: 2,
    createdAt: 1, claimActive: false, workType: 'planned', dependsOn: [], createdBy: 'human', externalSource: false, ...overrides,
  };
}

function bullpen(...tickets: WorkbenchTaskDetail[]) {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const posts: Post[] = [];
  const errors: string[] = [];
  const state = { at: START, down: [] as string[], refuses: '', tickets, projects: [POUR] };
  const now = (): Date => new Date(state.at);
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(url)).pathname;
    if (state.down.includes(path)) return new Response('{"error":"down"}', { status: 503 });
    if (state.refuses !== '' && String(init?.body).includes(state.refuses)) return new Response('{"error":"bad"}', { status: 400 });
    posts.push([path, JSON.parse(String(init?.body)) as Record<string, unknown>]);
    return new Response('{}');
  };
  const capability: CapabilityConfig = { get projects() { return state.projects; }, isProtected: () => false };
  const outbox = createWorkbenchOutbox(quietRetries(db));
  const preflightPosts = connectPreflightPosts({
    db, outbox, now, poster: createWorkbenchPreflightPoster({ baseUrl: 'http://workbench.test', agent: 'bullpen', fetch }),
    fingerprint: () => capabilityFingerprint(capability), everySeconds: 1_800, onError: (message) => errors.push(message),
  });
  const workbench = {
    listProjects: async () => [{ id: 'pour', name: 'pour', status: 'active' as const }],
    listTasks: async (_project: string, status: string) => (status === 'active' ? state.tickets : []),
  };
  const flush = async (): Promise<Post[]> => {
    await outbox.flush();
    return posts.splice(0);
  };
  const sweep = async (): Promise<Post[]> => {
    state.at += HALF_HOUR_MS;
    await sweepOnly({ db, redactor, workbench, capability, preflightPosts, now });
    await setImmediate();
    return posts.splice(0);
  };
  return { db, errors, state, now, flush, sweep };
}

const paths = (posts: readonly Post[]): string[] => posts.map(([path]) => path);

test('BULLPEN-700: a preflight sends each open ticket\'s result for its revision, without config values', async () => {
  const { flush, sweep } = bullpen(task('POUR-1'), task('POUR-2', { version: 5, description: 'Edit ~/notes on the Mac, then deploy it.' }));
  const sent = await sweep();
  assert.deepEqual(sent, [[RECORD, {
    checked_at: (START + HALF_HOUR_MS) / 1_000, ttl_seconds: 7_200, next_check_seconds: 1_800,
    results: [
      { task_id: 'POUR-1', task_version: 3, outcome: 'executable', reasons: [] },
      { task_id: 'POUR-2', task_version: 5, outcome: 'unsupported', reasons: [
        { code: 'unsupported', owner: 'foreground_agent', message: 'needs Kevin\'s Mac, which runs cannot reach' },
        { code: 'infrastructure', owner: 'kevin', message: 'asks for a deploy, and the project has none' },
      ] },
    ],
  }]]);
  assert.deepEqual(await flush(), [], 'a result already sent is not sent again');
});

test('BULLPEN-700: a permission, scope, hold or dependency change sends one invalidation before the new results', async () => {
  const h = bullpen(task('POUR-1'), task('POUR-2'));
  assert.deepEqual(paths(await h.sweep()), [RECORD], 'the first check has nothing to invalidate');
  const change = (overrides: Partial<WorkbenchTaskDetail>): void => {
    h.state.tickets = [task('POUR-1', overrides), task('POUR-2')];
  };
  const cases: [string, () => void, string[]][] = [
    ['nothing changed', () => {}, [RECORD]],
    ['only the revision changed', () => change({ version: 4 }), [RECORD]],
    ['permission', () => { h.state.projects = [{ ...POUR, kind: 'docs' }]; }, [INVALIDATE, RECORD]],
    ['scope', () => change({ version: 5, description: 'Something else.' }), [INVALIDATE, RECORD]],
    ['a dependency added', () => change({ version: 6, description: 'Something else.', dependsOn: ['POUR-2'], blockedBy: ['POUR-2'] }), [INVALIDATE, RECORD]],
    ['a dependency finished', () => change({ version: 6, description: 'Something else.', dependsOn: ['POUR-2'], blockedBy: [] }), [INVALIDATE, RECORD]],
    ['hold placed', () => upsertHold(h.db, { ticket: 'POUR-1', reason: 'later', setBy: 'kevin', setAt: h.now().toISOString(), untilIso: undefined }), [INVALIDATE, RECORD]],
    ['hold lifted', () => { deleteHold(h.db, 'POUR-1', h.now()); }, [INVALIDATE, RECORD]],
  ];
  for (const [name, apply, expected] of cases) {
    apply();
    const sent = await h.sweep();
    assert.deepEqual(paths(sent), expected, name);
    if (expected[0] === INVALIDATE) assert.deepEqual(sent[0]?.[1], { cause: 'permission', all: true }, name);
  }
});

test('BULLPEN-700: a held ticket is reported as refused, not executable, from the next send', async () => {
  const h = bullpen(task('POUR-1'));
  await h.sweep();
  upsertHold(h.db, { ticket: 'POUR-1', reason: 'private reason', setBy: 'kevin', setAt: h.now().toISOString(), untilIso: undefined });
  const [post] = await h.flush();
  assert.deepEqual(post?.[1]['results'], [{ task_id: 'POUR-1', task_version: 3, outcome: 'refused', reasons: [{ code: 'held', owner: 'kevin', message: 'on hold in Bullpen' }] }]);
});

test('BULLPEN-700: a failed send does not stop the sweep, is recorded, and is sent again', async () => {
  const h = bullpen(task('POUR-1'));
  h.state.down = [RECORD, INVALIDATE];
  assert.deepEqual(await h.sweep(), []);
  assert.match(h.errors.join('\n'), /preflight not posted/);
  assert.deepEqual(listEvents(h.db, 0, 50).filter((event) => event.kind === 'error'), []);
  h.state.down = [];
  assert.deepEqual(paths(await h.flush()), [RECORD], 'the result is retried');

  h.state.tickets = [task('POUR-1', { version: 4, description: 'Something else.' })];
  h.state.down = [INVALIDATE];
  assert.deepEqual(paths(await h.sweep()), [RECORD], 'a failed invalidation does not hold back the new result');
  h.state.down = [];
  assert.deepEqual(paths(await h.sweep()), [INVALIDATE, RECORD], 'the invalidation is retried');
});

test('BULLPEN-700: a refused batch does not hold back a later one, and an out-of-date result is never sent', async () => {
  const h = bullpen(task('POUR-1'));
  h.state.refuses = 'POUR-1';
  assert.deepEqual(await h.sweep(), []);
  h.state.tickets = [task('POUR-2')];
  assert.deepEqual(paths(await h.sweep()), [RECORD]);
  h.state.tickets = [task('POUR-1')];
  assert.deepEqual(await h.sweep(), []);
  h.state.refuses = '';
  h.state.at += CAPABILITY_STALE_MS + 1;
  assert.deepEqual(await h.flush(), []);
});

test('BULLPEN-857: with 501 tickets and the first batch refused, the second batch is still sent', async () => {
  const ids = Array.from({ length: 501 }, (_, index) => `POUR-${1_000 + index}`);
  const h = bullpen(...ids.map((id) => task(id)));
  h.state.refuses = 'POUR-1000';
  const sent = [...await h.sweep(), ...await h.flush()];
  assert.match(h.errors.join('\n'), /preflight not posted/);
  assert.deepEqual(sent.map(([path, body]) => [path, (body['results'] as { task_id: string }[]).map((result) => result.task_id)]), [[RECORD, ['POUR-1500']]]);
  h.state.refuses = '';
  const [retried, ...rest] = await h.flush();
  assert.deepEqual((retried?.[1]['results'] as { task_id: string }[]).map((result) => result.task_id), ids.slice(0, 500), 'the refused batch is kept and sent again');
  assert.deepEqual(rest, []);
});
