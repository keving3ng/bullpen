import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { listEvents } from '../store/events.js';
import { recordTicketSummary } from '../store/ticket-summaries.js';
import { flowOf } from '../history/flow.js';
import type { HistoryFeed } from '../history/feed.js';
import { HistorySource } from '../history/source.js';
import { createWorldDetailsPusher, WORLD_DETAILS_BATCH, WORLD_DETAILS_RETRY_MS } from './world-details-push.js';

const NOW = new Date('2026-12-10T15:00:00Z');
const PROJECTS = [{ name: 'overpour', workbenchProject: 'pour' }];
const SECRET = 'cms-secret-value';

const change = (ticket: string, project: string, cost: number | 'unknown') => ({
  ticket, project, shipped_at: '2026-12-08T10:30:00Z', idea_to_live_hours: 1, waiting_on_kevin_hours: 0, reworked: false, claude_cost_usd: cost,
});
const historyOf = (changes: ReturnType<typeof change>[]): HistoryFeed => (
  { generated_at: NOW.toISOString(), time_zone: 'UTC', flow: flowOf([], new Set(), NOW), days: [{ day: '2026-12-08', changes }], weeks: [] }
);
const HISTORY = historyOf([change('P-1', 'pour', 1.5), change('P-2', 'pour', 'unknown'), change('S-1', 'sec', 2)]);

type Reply = number | Error | 'html';

function pusher(replies: Reply[], history: () => HistoryFeed = () => HISTORY) {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  redactor.register('hunter2-token');
  recordTicketSummary(db, { ticket: 'P-1', runId: 'r1', what: 'Faster pours', why: 'so nobody waits', codePrefixes: [], now: NOW });
  const clock = { ms: NOW.getTime() };
  const posts: { url: string; auth: string; body: { version: number; changes: unknown[] } }[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    posts.push({ url: String(input), auth: String((init?.headers as Record<string, string>)['authorization']), body: JSON.parse(String(init?.body)) });
    const reply = replies.shift() ?? 200;
    if (reply instanceof Error) throw reply;
    const type = reply === 'html' ? 'text/html' : 'application/json';
    return new Response('{}', { status: reply === 'html' ? 200 : reply, headers: { 'content-type': type } });
  }) as typeof fetch;
  const push = createWorldDetailsPusher({
    db, redactor, baseUrl: 'https://kgeng.test', fetch: fakeFetch, getSecret: async () => SECRET, now: () => new Date(clock.ms),
    projects: PROJECTS, publicProjects: ['overpour'], history: async () => history(),
    subjects: () => new Map([['P-1', { title: 'Speed up hunter2-token pours', built_by: 'claude-mac' }]]),
  });
  const logged = () => listEvents(db, 0, 100).map((event) => [event.kind, event.payload]);
  return { push, posts, clock, logged, db };
}

test('BULLPEN-605: the private payload carries reference, tile, project, title, why, who and usage, with unknowns as null, sent with the bearer secret', async () => {
  const { push, posts } = pusher([]);
  await push();
  assert.equal(posts[0]?.url, 'https://kgeng.test/api/cms/output-world/details');
  assert.equal(posts[0]?.auth, `Bearer ${SECRET}`);
  assert.equal(posts[0]?.body.version, 1);
  assert.deepEqual(posts[0]?.body.changes, [
    { ref: 'P-1', tile: { project: 'overpour', day: '2026-12-08', n: 0 }, project: 'pour', title: 'Speed up [redacted] pours', why: 'so nobody waits', who: 'claude-mac', usage: { claude_cost_usd: 1.5 } },
    { ref: 'P-2', tile: { project: 'overpour', day: '2026-12-08', n: 1 }, project: 'pour', title: null, why: null, who: null, usage: { claude_cost_usd: null } },
    { ref: 'S-1', tile: { project: null, day: '2026-12-08', n: 0 }, project: 'sec', title: null, why: null, who: null, usage: { claude_cost_usd: 2 } },
  ]);
});

test('BULLPEN-605: a missing receiving route is silent and retried no more than hourly, then everything arrives once', async () => {
  for (const missing of [404, 405, 'html'] as const) {
    const { push, posts, clock, logged } = pusher([missing]);
    await push();
    await push();
    assert.equal(posts.length, 1, String(missing));
    assert.deepEqual(logged(), [], String(missing));
    clock.ms += WORLD_DETAILS_RETRY_MS;
    await push();
    await push();
    assert.equal(posts.length, 2, String(missing));
    assert.equal(posts[1]?.body.changes.length, 3, String(missing));
  }
});

test('BULLPEN-605: a failing route is logged once, by step and status only', async () => {
  const { push, posts, clock, logged, db } = pusher([500, 500, new Error(`refused ${SECRET}`)]);
  for (let turn = 0; turn < 3; turn += 1) {
    await push();
    clock.ms += WORLD_DETAILS_RETRY_MS;
  }
  assert.equal(posts.length, 3);
  assert.deepEqual(logged(), [['error', { stage: 'world_details', step: 'post', status: 500 }], ['error', { stage: 'world_details', step: 'post' }]]);
  assert.doesNotMatch(JSON.stringify(listEvents(db, 0, 100)), /cms-secret-value|pours|nobody/);
});

test('BULLPEN-605: a long history goes in batches, and only changed details are sent again', async () => {
  const many = Array.from({ length: WORLD_DETAILS_BATCH + 1 }, (_, index) => change(`P-${index}`, 'pour', 1));
  let history = historyOf(many);
  const { push, posts } = pusher([], () => history);
  await push();
  assert.deepEqual(posts.map((post) => post.body.changes.length), [WORLD_DETAILS_BATCH, 1]);
  history = historyOf([...many, change('P-new', 'pour', 1)]);
  await push();
  assert.deepEqual(posts.map((post) => post.body.changes.length), [WORLD_DETAILS_BATCH, 1, 1]);
});

test('BULLPEN-605: who built a change is the last claimant before it was done, and its title comes from the ticket', async () => {
  const at = NOW.getTime() / 1_000 - 7_200;
  const event = (id: number, kind: string, actor: string, offset: number, data: Record<string, unknown> = {}) => (
    { id, task_id: 'A-1', kind, actor, created_at: at + offset, body: JSON.stringify(data) }
  );
  const source = new HistorySource({
    db: openDatabase(':memory:'),
    workbench: {
      listDoneTasks: () => Promise.resolve([{ id: 'A-1', project_id: 'alpha', title: 'Sharper maps', labels: [], work_type: 'planned', created_at: at, completed_at: at + 60 }]),
      listEvents: () => Promise.resolve([
        event(1, 'created', 'kevin', 0, { status: 'ready' }),
        event(2, 'claim', 'first-agent', 10),
        event(3, 'claim_transferred', 'first-agent', 20, { new_owner: 'second-agent' }),
        event(4, 'updated', 'second-agent', 60, { status: 'done' }),
        event(5, 'claim', 'late-agent', 90),
      ]),
    },
    timeZone: 'UTC',
    now: () => NOW,
    onError: (error) => assert.fail(String(error)),
  });
  await source.refresh();
  assert.deepEqual(source.subjects().get('A-1'), { title: 'Sharper maps', built_by: 'second-agent' });
});
