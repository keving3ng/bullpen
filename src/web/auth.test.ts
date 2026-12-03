import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createHealthServer } from '../health.js';
import type { HealthDeps } from '../health.js';
import { openDatabase } from '../store/db.js';
import { issueLoginToken } from './sessions.js';

const NOW = new Date('2026-12-03T19:00:00Z');
const STATUS_OK = 200;
const STATUS_SEE_OTHER = 303;
const STATUS_UNAUTHORIZED = 401;
const STATUS_UNAVAILABLE = 503;
const NO_LINK_PAGE = "Send /web to Leon's bot to get a login link.\n";
const SESSION_COOKIE_PATTERN = /^bullpen_session=[0-9a-f]{64}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200$/;

async function withServer(run: (base: string, db: ReturnType<typeof openDatabase>, setNow: (at: Date) => void) => Promise<void>): Promise<void> {
  const db = openDatabase(':memory:');
  let now = NOW;
  const deps: HealthDeps = {
    startedAt: NOW.getTime(),
    isDbOk: () => true,
    lastPollOkAt: () => undefined,
    lastSchedulerTickAt: () => undefined,
    now: () => now.getTime(),
    web: { db, now: () => now },
  };
  const server = createHealthServer(deps);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`, db, (at) => { now = at; });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function login(base: string, token: string): Promise<Response> {
  return fetch(`${base}/login?t=${token}`, { redirect: 'manual' });
}

function sessionCookieOf(response: Response): string {
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

test('GET / without a session is a 401 page', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/`);
    assert.equal(response.status, STATUS_UNAUTHORIZED);
    assert.equal(await response.text(), NO_LINK_PAGE);
  });
});

test('login sets the session cookie, redirects to /, and opens /', async () => {
  await withServer(async (base, db) => {
    const response = await login(base, issueLoginToken(db, NOW));
    assert.equal(response.status, STATUS_SEE_OTHER);
    assert.equal(response.headers.get('location'), '/');
    assert.match(response.headers.get('set-cookie') ?? '', SESSION_COOKIE_PATTERN);
    const home = await fetch(`${base}/`, { headers: { cookie: sessionCookieOf(response) } });
    assert.equal(home.status, STATUS_OK);
  });
});

test('login token is single-use over HTTP', async () => {
  await withServer(async (base, db) => {
    const token = issueLoginToken(db, NOW);
    assert.equal((await login(base, token)).status, STATUS_SEE_OTHER);
    const replay = await login(base, token);
    assert.equal(replay.status, STATUS_UNAUTHORIZED);
    assert.equal(replay.headers.get('set-cookie'), null);
  });
});

test('missing, bad and expired login tokens get 401', async () => {
  await withServer(async (base, db, setNow) => {
    assert.equal((await fetch(`${base}/login`, { redirect: 'manual' })).status, STATUS_UNAUTHORIZED);
    assert.equal((await login(base, 'nope')).status, STATUS_UNAUTHORIZED);
    const token = issueLoginToken(db, NOW);
    setNow(new Date(NOW.getTime() + 10 * 60_000));
    assert.equal((await login(base, token)).status, STATUS_UNAUTHORIZED);
  });
});

test('forged cookie 401', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/`, { headers: { cookie: `bullpen_session=${'a'.repeat(64)}` } });
    assert.equal(response.status, STATUS_UNAUTHORIZED);
  });
});

test('a session expires after 12 hours', async () => {
  await withServer(async (base, db, setNow) => {
    const cookie = sessionCookieOf(await login(base, issueLoginToken(db, NOW)));
    setNow(new Date(NOW.getTime() + 12 * 60 * 60_000));
    assert.equal((await fetch(`${base}/`, { headers: { cookie } })).status, STATUS_UNAUTHORIZED);
  });
});

test('/healthz and /readyz stay open without a session', async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(`${base}/healthz`)).status, STATUS_OK);
    assert.equal((await fetch(`${base}/readyz`)).status, STATUS_UNAVAILABLE);
  });
});

test('a login token of the wrong shape is rejected before any database write', async () => {
  await withServer(async (base, db) => {
    const before = db.prepare('SELECT COUNT(*) AS n FROM web_sessions').get()?.['n'];
    for (const bad of ['', 'x', 'A'.repeat(64), `${'a'.repeat(63)}'`, 'a'.repeat(65)]) {
      assert.equal((await login(base, encodeURIComponent(bad))).status, STATUS_UNAUTHORIZED, bad);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM web_sessions').get()?.['n'], before);
  });
});

test('web routes deny by default and send nosniff', async () => {
  await withServer(async (base, db) => {
    const unknown = await fetch(`${base}/api/anything`);
    assert.equal(unknown.status, STATUS_UNAUTHORIZED);
    assert.equal(unknown.headers.get('x-content-type-options'), 'nosniff');
    const response = await login(base, issueLoginToken(db, NOW));
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    const cookie = sessionCookieOf(response);
    const home = await fetch(`${base}/`, { headers: { cookie } });
    assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await fetch(`${base}/api/anything`, { headers: { cookie } })).status, 404);
  });
});
