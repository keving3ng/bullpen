import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { listEvents } from '../store/events.js';
import type { HistoryFeed } from '../history/feed.js';
import { buildWorldFeed } from './world-feed.js';
import { createWorldFeedPusher } from './world-feed-push.js';

const NOW = new Date('2026-12-10T15:00:00Z');
const TZ = 'America/Toronto';

const change = (project: string, shippedAt: string) => ({
  ticket: 'X-1', project, shipped_at: shippedAt, idea_to_live_hours: 1, waiting_on_kevin_hours: 0, reworked: false, claude_cost_usd: 1,
});
/** The shipped history (src/history/) as the private scoreboard reads it: Workbench project ids, days in Toronto time. */
const HISTORY: HistoryFeed = {
  generated_at: NOW.toISOString(),
  time_zone: TZ,
  days: [
    { day: '2026-12-08', changes: [change('pour', '2026-12-08T10:30:00Z'), change('sec', '2026-12-08T22:10:00Z')] },
    { day: '2026-12-09', changes: [change('site', '2026-12-10T04:30:00Z'), change('unconfigured', '2026-12-10T04:40:00Z')] },
  ],
  weeks: [],
};
const PROJECTS = [
  { name: 'overpour', workbenchProject: 'pour' },
  { name: 'secret-project', workbenchProject: 'sec' },
  { name: 'kgeng.dev', workbenchProject: 'site' },
];

test('BULLPEN-121, BULLPEN-96: the feed is every change in the shipped history as {project, day}: approved keys, null for the rest, the history\'s own days, nothing else', () => {
  const feed = buildWorldFeed(HISTORY, { projects: PROJECTS, publicProjects: ['overpour', 'kgeng.dev', 'unconfigured'], now: () => NOW });
  assert.deepEqual(feed, {
    version: 1,
    generated_at: '2026-12-10T15:00:00.000Z',
    changes: [
      { project: 'overpour', day: '2026-12-08' },
      { project: null, day: '2026-12-08' },
      { project: 'kgeng-dev', day: '2026-12-09' },
      { project: null, day: '2026-12-09' },
    ],
  });
});

test('BULLPEN-121: a project the site does not approve goes out as null even when Bullpen lists it as public', () => {
  const feed = buildWorldFeed(HISTORY, { projects: PROJECTS, publicProjects: ['secret-project'], now: () => NOW });
  assert.deepEqual(feed.changes.map((entry) => entry.project), [null, null, null, null]);
});

function pusherWith(status: number | Error, history: () => HistoryFeed | undefined = () => HISTORY) {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const posts: { url: string; method: string; auth: string; body: unknown }[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    posts.push({ url: String(input), method: init?.method ?? '', auth: String((init?.headers as Record<string, string>)['authorization']), body: JSON.parse(String(init?.body)) });
    if (status instanceof Error) throw status;
    return new Response('{}', { status });
  }) as typeof fetch;
  const push = createWorldFeedPusher({
    db, redactor, baseUrl: 'https://kgeng.test', fetch: fakeFetch, getSecret: async () => 'cms-secret-value', now: () => NOW,
    projects: PROJECTS, publicProjects: ['overpour'], history: async () => history(),
  });
  return { db, push, posts };
}

test('BULLPEN-121: a push POSTs the feed to /api/cms/output-world with the bearer secret, and an unchanged feed is not sent again', async () => {
  const { push, posts } = pusherWith(200);
  await push();
  await push();
  assert.equal(posts.length, 1);
  assert.equal(posts[0]?.url, 'https://kgeng.test/api/cms/output-world');
  assert.equal(posts[0]?.method, 'POST');
  assert.equal(posts[0]?.auth, 'Bearer cms-secret-value');
  assert.deepEqual(Object.keys(posts[0]?.body as object), ['version', 'generated_at', 'changes']);
});

test('BULLPEN-121: a refused or failed POST is one error event without the secret, and the next push tries again', async () => {
  const refused = pusherWith(401);
  await refused.push();
  await refused.push();
  assert.equal(refused.posts.length, 2, 'not recorded as sent');
  const errors = listEvents(refused.db, 0, 100).filter((event) => event.kind === 'error' && event.payload['stage'] === 'world_feed');
  assert.equal(errors.length, 1, 'the same failure is logged once');
  assert.deepEqual(errors[0]?.payload, { stage: 'world_feed', step: 'post', status: 401 });
  const down = pusherWith(new Error('connect ECONNREFUSED kgeng.test'));
  await down.push();
  const failure = listEvents(down.db, 0, 100).find((event) => event.payload['stage'] === 'world_feed');
  assert.deepEqual(failure?.payload, { stage: 'world_feed', step: 'post' });
});

test('BULLPEN-96: with no shipped history to read, nothing is sent (an empty feed would wipe the city)', async () => {
  const { push, posts } = pusherWith(200, () => undefined);
  await push();
  assert.equal(posts.length, 0);
});
