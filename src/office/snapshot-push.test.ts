import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { TurnContext } from '../leon/turn-context.js';
import type { Job } from '../store/jobs.js';
import { listEvents } from '../store/events.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { createSnapshotPusher, dedupeKeyOf, pushAfterJob } from './snapshot-push.js';
import type { SnapshotPushDeps } from './snapshot-push.js';
import type { OfficeSnapshot } from './snapshot-schema.js';

const BASE_URL = 'https://kgeng.example.test';
const SECRET = 'cms-admin-secret-value-xyz';
const MINUTE_MS = 60_000;

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  redirect: RequestRedirect | undefined;
}

function snapshotAt(time: Date, overrides: Partial<OfficeSnapshot> = {}): OfficeSnapshot {
  const at = time.toISOString();
  return {
    version: 1,
    generated_at: at,
    agents: [
      { id: 'leon', role: 'chief_of_staff', state: 'idle', project: null, since: at },
      { id: 'tess', role: 'triage', state: 'idle', project: null, since: '2026-12-03T01:00:00.000Z' },
    ],
    projects: [],
    totals: { shipped_24h: 0, runs_24h: 0, triaged_24h: 0 },
    ...overrides,
  };
}

interface Setup {
  db: DatabaseSync;
  redactor: Redactor;
  calls: Call[];
  clock: { now: Date };
  respond: { status: number; fail: boolean };
  build: { snapshot: () => OfficeSnapshot };
  secretReads: { count: number; fail: boolean };
  sleeps: number[];
  /** Runs once on the next fetch, before it answers (to trigger during an in-flight push). */
  duringFetch: { hook: (() => void) | undefined };
  push: () => Promise<void>;
}

function setup(): Setup {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const calls: Call[] = [];
  const clock = { now: new Date('2026-12-03T12:00:00.000Z') };
  const respond = { status: 200, fail: false };
  const secretReads = { count: 0, fail: false };
  const sleeps: number[] = [];
  const duringFetch: { hook: (() => void) | undefined } = { hook: undefined };
  const build = { snapshot: (): OfficeSnapshot => snapshotAt(clock.now) };
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const hook = duringFetch.hook;
    duringFetch.hook = undefined;
    hook?.();
    if (respond.fail) throw new Error('connect ECONNREFUSED 10.0.0.9:443 kgeng.example.test');
    calls.push({
      method: init?.method ?? 'GET',
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === 'string' ? init.body : '',
      redirect: init?.redirect,
    });
    return new Response('{}', { status: respond.status });
  };
  const deps: SnapshotPushDeps = {
    db,
    redactor,
    baseUrl: BASE_URL,
    fetch: fetchFn as typeof fetch,
    getSecret: async () => {
      secretReads.count += 1;
      if (secretReads.fail) throw new Error('vault_secret_missing');
      return SECRET;
    },
    now: () => clock.now,
    snapshot: () => build.snapshot(),
    sleep: async (ms) => { sleeps.push(ms); clock.now = new Date(clock.now.getTime() + ms); },
  };
  return { db, redactor, calls, clock, respond, build, secretReads, sleeps, duringFetch, push: createSnapshotPusher(deps) };
}

function errorEvents(s: Setup): Record<string, unknown>[] {
  return listEvents(s.db, 0, 100).filter((event) => event.kind === 'error').map((event) => event.payload);
}

test('PUTs the validated snapshot with the bearer secret to the snapshot path', async () => {
  const s = setup();
  await s.push();
  assert.equal(s.calls.length, 1);
  const call = s.calls[0];
  assert.equal(call?.method, 'PUT');
  assert.equal(call?.url, `${BASE_URL}/api/cms/bullpen-snapshot`);
  assert.equal(call?.headers['authorization'], `Bearer ${SECRET}`);
  assert.equal(call?.headers['content-type'], 'application/json');
  assert.equal(call?.redirect, 'error');
  assert.equal(JSON.parse(call?.body ?? '{}').version, 1);
  assert.deepEqual(errorEvents(s), []);
});

test('an invalid snapshot is never sent and logs one error without values', async () => {
  const s = setup();
  s.build.snapshot = () => snapshotAt(s.clock.now, { totals: { shipped_24h: 10_000, runs_24h: 0, triaged_24h: 0 } });
  await s.push();
  assert.deepEqual(s.calls, []);
  assert.equal(s.secretReads.count, 0);
  assert.deepEqual(errorEvents(s), [{ stage: 'office_snapshot', step: 'validate', problems: 1 }]);
});

test('an identical snapshot is not re-sent within 25 minutes, even though generated_at moves', async () => {
  const s = setup();
  await s.push();
  s.clock.now = new Date(s.clock.now.getTime() + 24 * MINUTE_MS);
  await s.push();
  assert.equal(s.calls.length, 1);
  s.clock.now = new Date(s.clock.now.getTime() + 2 * MINUTE_MS);
  await s.push();
  assert.equal(s.calls.length, 2);
});

test('a changed snapshot is sent at once', async () => {
  const s = setup();
  await s.push();
  s.clock.now = new Date(s.clock.now.getTime() + MINUTE_MS);
  s.build.snapshot = () => snapshotAt(s.clock.now, { totals: { shipped_24h: 1, runs_24h: 1, triaged_24h: 0 } });
  await s.push();
  assert.equal(s.calls.length, 2);
});

test('dedupe key ignores generated_at and a since equal to it, but not a real since', () => {
  const a = snapshotAt(new Date('2026-12-03T12:00:00.000Z'));
  const b = snapshotAt(new Date('2026-12-03T12:10:00.000Z'));
  assert.equal(dedupeKeyOf(a), dedupeKeyOf(b));
  const c = snapshotAt(new Date('2026-12-03T12:10:00.000Z'));
  const tess = c.agents[1];
  assert.ok(tess !== undefined);
  tess.since = '2026-12-03T02:00:00.000Z';
  assert.notEqual(dedupeKeyOf(a), dedupeKeyOf(c));
});

test('a failed push is not remembered, so the next trigger retries', async () => {
  const s = setup();
  s.respond.status = 400;
  await s.push();
  s.respond.status = 200;
  await s.push();
  assert.equal(s.calls.length, 2);
});

for (const status of [400, 401, 413, 429, 503]) {
  test(`status ${status} logs one error event with the status only and does not throw`, async () => {
    const s = setup();
    s.respond.status = status;
    await s.push();
    assert.equal(s.calls.length, 1);
    assert.deepEqual(errorEvents(s), [{ stage: 'office_snapshot', step: 'put', status }]);
  });
}

test('a network failure logs the step only, never the error text', async () => {
  const s = setup();
  s.respond.fail = true;
  await s.push();
  assert.deepEqual(errorEvents(s), [{ stage: 'office_snapshot', step: 'put' }]);
  assert.ok(!JSON.stringify(listEvents(s.db, 0, 100)).includes('ECONNREFUSED'));
});

test('an unreadable secret logs the step only and sends nothing', async () => {
  const s = setup();
  s.secretReads.fail = true;
  await s.push();
  assert.deepEqual(s.calls, []);
  assert.deepEqual(errorEvents(s), [{ stage: 'office_snapshot', step: 'secret' }]);
});

test('the secret is registered with the redactor', async () => {
  const s = setup();
  await s.push();
  assert.equal(s.redactor.redact(`token ${SECRET}`), 'token [redacted]');
});

test('a trigger during an in-flight push is coalesced into one trailing push that shows the newer state', async () => {
  const s = setup();
  let finished = false;
  s.build.snapshot = () => snapshotAt(s.clock.now, { totals: { shipped_24h: finished ? 1 : 0, runs_24h: 1, triaged_24h: 0 } });
  s.duringFetch.hook = () => { finished = true; void s.push(); void s.push(); };
  await s.push();
  assert.equal(s.calls.length, 2);
  assert.equal(JSON.parse(s.calls[0]?.body ?? '{}').totals.shipped_24h, 0);
  assert.equal(JSON.parse(s.calls[1]?.body ?? '{}').totals.shipped_24h, 1);
});

test('PUT attempts are at least 5 seconds apart', async () => {
  const s = setup();
  await s.push();
  s.build.snapshot = () => snapshotAt(s.clock.now, { totals: { shipped_24h: 1, runs_24h: 0, triaged_24h: 0 } });
  await s.push();
  assert.equal(s.calls.length, 2);
  assert.deepEqual(s.sleeps, [5_000]);
});

for (const failure of ['429', '503', 'network']) {
  test(`after a ${failure} failure the next attempt waits 60 seconds`, async () => {
    const s = setup();
    if (failure === 'network') s.respond.fail = true;
    else s.respond.status = Number(failure);
    await s.push();
    s.respond.fail = false;
    s.respond.status = 200;
    const failedAt = s.clock.now.getTime();
    await s.push();
    assert.equal(s.calls.length, failure === 'network' ? 1 : 2);
    assert.ok(s.clock.now.getTime() - failedAt >= 60_000);
    assert.deepEqual(s.sleeps, [60_000]);
  });
}

test('a repeated failure is logged once, a changed one again, and the same one again after an hour', async () => {
  const s = setup();
  s.respond.status = 400;
  for (let i = 0; i < 3; i += 1) {
    s.build.snapshot = () => snapshotAt(s.clock.now, { totals: { shipped_24h: i, runs_24h: 0, triaged_24h: 0 } });
    await s.push();
  }
  assert.equal(errorEvents(s).length, 1);
  s.respond.status = 401;
  await s.push();
  assert.equal(errorEvents(s).length, 2);
  s.clock.now = new Date(s.clock.now.getTime() + 61 * MINUTE_MS);
  await s.push();
  assert.equal(errorEvents(s).length, 3);
});

test('a snapshot build failure logs step build and sends nothing', async () => {
  const s = setup();
  s.build.snapshot = () => { throw new Error('db locked at /data/bullpen.db'); };
  await s.push();
  assert.deepEqual(s.calls, []);
  assert.deepEqual(errorEvents(s), [{ stage: 'office_snapshot', step: 'build' }]);
});

test('the response body is released', async () => {
  const s = setup();
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  const db = s.db;
  const push = createSnapshotPusher({
    db, redactor: s.redactor, baseUrl: BASE_URL,
    fetch: (async () => new Response(body, { status: 200 })) as typeof fetch,
    getSecret: async () => SECRET, now: () => s.clock.now, snapshot: () => snapshotAt(s.clock.now), sleep: async () => undefined,
  });
  await push();
  assert.equal(cancelled, true);
});

test('pushAfterJob returns the runner result and pushes after it; no push when the runner throws', async () => {
  let pushes = 0;
  const push = async (): Promise<void> => { pushes += 1; };
  const job = {} as Job;
  const fireAt = new Date();
  assert.equal(await pushAfterJob(async () => 'ok', push)(job, fireAt), 'ok');
  assert.equal(pushes, 1);
  assert.equal(await pushAfterJob(async () => 'skipped', push)(job, fireAt), 'skipped');
  assert.equal(pushes, 2);
  await assert.rejects(pushAfterJob(async () => { throw new Error('beat failed'); }, push)(job, fireAt));
  assert.equal(pushes, 2);
});

test('TurnContext.isOpen follows the open turn', () => {
  const turn = new TurnContext();
  assert.equal(turn.isOpen(), false);
  turn.begin({ kind: 'heartbeat' });
  assert.equal(turn.isOpen(), true);
  turn.end();
  assert.equal(turn.isOpen(), false);
});
