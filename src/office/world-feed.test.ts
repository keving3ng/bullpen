import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { listEvents } from '../store/events.js';
import { flowOf } from '../history/flow.js';
import type { HistoryFeed } from '../history/feed.js';
import { buildWorldFeed } from './world-feed.js';
import { createWorldFeedPusher, worldFeedOutages } from './world-feed-push.js';
import { pushAfterJob } from './snapshot-push.js';
import type { DatabaseSync } from 'node:sqlite';

const NOW = new Date('2026-12-10T15:00:00Z');
const TZ = 'America/Toronto';

const change = (project: string, shippedAt: string) => ({
  ticket: 'X-1', project, shipped_at: shippedAt, idea_to_live_hours: 1, waiting_on_kevin_hours: 0, reworked: false, claude_cost_usd: 1,
});
/** The shipped history (src/history/) as the private scoreboard reads it: Workbench project ids, days in Toronto time. */
const HISTORY: HistoryFeed = {
  generated_at: NOW.toISOString(),
  time_zone: TZ,
  flow: flowOf([], new Set(), NOW),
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

test('BULLPEN-297: Boardroom is named on the map, as Kevin chose on SITE-90', () => {
  const history = { days: [{ day: '2026-12-20', changes: [{ project: 'boardroom' }] }] } as unknown as HistoryFeed;
  const feed = buildWorldFeed(history, { projects: [{ name: 'boardroom', workbenchProject: 'boardroom' }], publicProjects: ['boardroom'], now: () => NOW });
  assert.deepEqual(feed.changes, [{ project: 'boardroom', day: '2026-12-20' }]);
});

test('BULLPEN-121: a project the site does not approve goes out as null even when Bullpen lists it as public', () => {
  const feed = buildWorldFeed(HISTORY, { projects: PROJECTS, publicProjects: ['secret-project'], now: () => NOW });
  assert.deepEqual(feed.changes.map((entry) => entry.project), [null, null, null, null]);
});

type Reply = number | Error | 'hang';

/** A pusher on `db` (a second one on the same db is a restart) with a clock and retry timers the test drives. */
function pusherWith(replies: Reply[] | Reply, options: { db?: DatabaseSync; history?: () => HistoryFeed | undefined; clock?: { ms: number } } = {}) {
  const db = options.db ?? openDatabase(':memory:');
  const clock = options.clock ?? { ms: NOW.getTime() };
  const redactor = new Redactor();
  const posts: { url: string; method: string; auth: string; body: { changes: unknown[] } }[] = [];
  const timers: { at: number; retry: () => Promise<void> }[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    posts.push({ url: String(input), method: init?.method ?? '', auth: String((init?.headers as Record<string, string>)['authorization']), body: JSON.parse(String(init?.body)) });
    const reply = Array.isArray(replies) ? replies.shift() ?? 200 : replies;
    if (reply === 'hang') return new Promise<Response>(() => undefined);
    if (reply instanceof Error) throw reply;
    return new Response('{}', { status: reply });
  }) as typeof fetch;
  const history = options.history ?? (() => HISTORY);
  const push = createWorldFeedPusher({
    db, redactor, baseUrl: 'https://kgeng.test', fetch: fakeFetch, getSecret: async () => 'cms-secret-value', now: () => new Date(clock.ms),
    projects: PROJECTS, publicProjects: ['overpour'], history: async () => history(), schedule: (retry, ms) => { timers.push({ at: clock.ms + ms, retry }); },
  });
  const events = () => listEvents(db, 0, 100).filter((event) => event.payload['stage'] === 'world_feed');
  /** Moves the clock to the earliest retry timer and fires it; resolves after its push. */
  const fireNextRetry = async (): Promise<void> => {
    timers.sort((a, b) => a.at - b.at);
    const timer = timers.shift();
    assert.ok(timer, 'a retry is scheduled');
    clock.ms = timer.at;
    await timer.retry();
  };
  return { db, clock, push, posts, timers, events, fireNextRetry };
}

test('BULLPEN-121, BULLPEN-260: a push POSTs the feed with the bearer secret; an unchanged feed is not sent again, even after a restart', async () => {
  const first = pusherWith(200);
  await first.push();
  await first.push();
  assert.equal(first.posts.length, 1);
  assert.equal(first.posts[0]?.url, 'https://kgeng.test/api/cms/output-world');
  assert.equal(first.posts[0]?.method, 'POST');
  assert.equal(first.posts[0]?.auth, 'Bearer cms-secret-value');
  assert.deepEqual(Object.keys(first.posts[0]?.body as object), ['version', 'generated_at', 'changes']);
  const restarted = pusherWith(200, { db: first.db });
  await restarted.push();
  assert.equal(restarted.posts.length, 0, 'BULLPEN-260: the accepted feed is remembered across a restart');
});

test('BULLPEN-121, BULLPEN-260: repeated failures back off, log only the step and status (no secret, once per failure), alert once, survive a restart and catch up with the latest history on recovery', async () => {
  let history = HISTORY;
  const down = pusherWith([new Error('connect ECONNREFUSED kgeng.test'), 500, 500], { history: () => history });
  await down.push();
  await down.push();
  await down.push();
  assert.equal(down.posts.length, 1, 'triggers during the back-off send nothing');
  assert.equal(down.timers.length, 1, 'one retry timer, not one per trigger');
  assert.equal(down.timers[0]?.at, NOW.getTime() + 60_000, 'first back-off is 1 min');
  await down.fireNextRetry();
  assert.equal(down.timers[0]?.at, down.clock.ms + 120_000, 'the back-off doubles');
  assert.deepEqual(worldFeedOutages(down.db), [], 'two failures are not an outage yet');
  await down.fireNextRetry();
  assert.equal(down.posts.length, 3);
  assert.deepEqual(worldFeedOutages(down.db), ['publish:world_feed'], 'the third failure in a row is an outage for the heartbeat');
  const errors = [['error', { stage: 'world_feed', step: 'post' }], ['error', { stage: 'world_feed', step: 'post', status: 500 }]];
  assert.deepEqual(down.events().map((event) => [event.kind, event.payload]), errors, 'a network failure names no host; the repeated 500 is logged once');
  assert.ok(!JSON.stringify(listEvents(down.db, 0, 100)).includes('cms-secret-value'));

  // Restart mid back-off: the pending update and its retry time are read back; nothing is sent early.
  history = { ...HISTORY, days: [...HISTORY.days, { day: '2026-12-10', changes: [change('pour', '2026-12-10T12:00:00Z')] }] };
  const restarted = pusherWith(200, { db: down.db, clock: down.clock, history: () => history });
  await restarted.push();
  assert.equal(restarted.posts.length, 0);
  assert.equal(restarted.timers[0]?.at, down.clock.ms + 240_000, 'the stored back-off is kept');
  await restarted.fireNextRetry();
  assert.equal(restarted.posts.length, 1);
  assert.equal(restarted.posts[0]?.body.changes.length, 5, 'the latest history, including what shipped during the outage');
  assert.deepEqual(worldFeedOutages(down.db), []);
  assert.deepEqual(restarted.events().map((event) => [event.kind, event.payload['recovered'], event.payload['failures']]), [['error', undefined, undefined], ['error', undefined, undefined], ['health', true, 3]]);
  await restarted.push();
  assert.equal(restarted.posts.length, 1, 'caught up: nothing more to send');
});

test('BULLPEN-260: a hanging or failing site never holds up a coordinator job', async () => {
  const hanging = pusherWith('hang');
  const job = { name: 'heartbeat' } as Parameters<ReturnType<typeof pushAfterJob>>[0];
  assert.equal(await pushAfterJob(async () => 'ok', hanging.push)(job, NOW), 'ok');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(hanging.posts.length, 1, 'the push started');
  const failing = pusherWith(500);
  await failing.push();
  // In back-off the trigger returns at once without a request.
  assert.equal(await pushAfterJob(async () => 'ok', failing.push)(job, NOW), 'ok');
  await failing.push();
  assert.equal(failing.posts.length, 1);
});

test('BULLPEN-96: with no shipped history to read, nothing is sent (an empty feed would wipe the city)', async () => {
  const { push, posts } = pusherWith(200, { history: () => undefined });
  await push();
  assert.equal(posts.length, 0);
});
