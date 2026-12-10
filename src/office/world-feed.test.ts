import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { listEvents } from '../store/events.js';
import { buildWorldFeed } from './world-feed.js';
import { createWorldFeedPusher } from './world-feed-push.js';

const NOW = new Date('2026-12-10T15:00:00Z');
const TZ = 'America/Toronto';

function seeded() {
  const db = openDatabase(':memory:');
  const insert = db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome) VALUES (?, ?, ?, 0, 'done', ?, ?, ?)");
  insert.run('r1', 'overpour', 'POUR-1', '2026-12-08T10:00:00Z', '2026-12-08T10:30:00Z', 'done');
  insert.run('r2', 'secret-project', 'SEC-1', '2026-12-09T03:00:00Z', '2026-12-09T03:10:00Z', 'done');
  insert.run('r3', 'overpour', 'POUR-2', '2026-12-10T01:00:00Z', '2026-12-10T01:30:00Z', 'blocked');
  insert.run('r4', 'kgeng.dev', 'KG-1', '2026-12-10T04:00:00Z', '2026-12-10T04:30:00Z', 'done');
  return db;
}

test('BULLPEN-121: the feed is every shipped change as {project, day}: approved keys, null for the rest, the day in Toronto time, nothing else', () => {
  const feed = buildWorldFeed({ db: seeded(), publicProjects: ['overpour', 'kgeng.dev'], tz: TZ, now: () => NOW });
  assert.deepEqual(feed, {
    version: 1,
    generated_at: '2026-12-10T15:00:00.000Z',
    changes: [
      { project: 'overpour', day: '2026-12-08' },
      { project: null, day: '2026-12-08' },
      { project: 'kgeng-dev', day: '2026-12-09' },
    ],
  });
});

test('BULLPEN-121: a project the site does not approve goes out as null even when Bullpen lists it as public', () => {
  const feed = buildWorldFeed({ db: seeded(), publicProjects: ['secret-project'], tz: TZ, now: () => NOW });
  assert.deepEqual(feed.changes.map((change) => change.project), [null, null, null]);
});

function pusherWith(status: number | Error) {
  const db = seeded();
  const redactor = new Redactor();
  const posts: { url: string; method: string; auth: string; body: unknown }[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    posts.push({ url: String(input), method: init?.method ?? '', auth: String((init?.headers as Record<string, string>)['authorization']), body: JSON.parse(String(init?.body)) });
    if (status instanceof Error) throw status;
    return new Response('{}', { status });
  }) as typeof fetch;
  const push = createWorldFeedPusher({
    db, redactor, baseUrl: 'https://kgeng.test', fetch: fakeFetch, getSecret: async () => 'cms-secret-value', now: () => NOW,
    publicProjects: ['overpour'], tz: TZ,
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
