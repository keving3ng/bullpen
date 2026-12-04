import assert from 'node:assert/strict';
import { connect } from 'node:net';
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
const BAD_LINK_PAGE = "This login link is invalid, used or expired. Send /web to Leon's bot for a new one.\n";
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

const FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded';

/** POST /login with the form body the sign-in page submits. */
async function login(base: string, token: string): Promise<Response> {
  return fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': FORM_CONTENT_TYPE }, body: `t=${token}` });
}

async function loginPage(base: string, token: string): Promise<Response> {
  return fetch(`${base}/login?t=${token}`, { redirect: 'manual' });
}

function loginUsedFlag(db: ReturnType<typeof openDatabase>): unknown {
  return db.prepare("SELECT used FROM web_sessions WHERE kind = 'login'").get()?.['used'];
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

test('GET /login shows a sign-in form and does not use up the token', async () => {
  await withServer(async (base, db) => {
    const token = issueLoginToken(db, NOW);
    for (let fetchCount = 0; fetchCount < 3; fetchCount += 1) {
      const page = await loginPage(base, token);
      assert.equal(page.status, STATUS_OK);
      assert.equal(page.headers.get('set-cookie'), null);
      assert.equal(page.headers.get('cache-control'), 'no-store');
      assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
      assert.match(page.headers.get('content-type') ?? '', /^text\/html/);
      assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'.*form-action 'self'/);
      const html = await page.text();
      assert.match(html, /<form method="post" action="\/login">/);
      assert.ok(html.includes(`name="t" value="${token}"`));
    }
    assert.equal(loginUsedFlag(db), 0);
  });
});

test('GET then POST signs in; the token then fails on GET and POST', async () => {
  await withServer(async (base, db) => {
    const token = issueLoginToken(db, NOW);
    assert.equal((await loginPage(base, token)).status, STATUS_OK);
    const response = await login(base, token);
    assert.equal(response.status, STATUS_SEE_OTHER);
    assert.equal(response.headers.get('location'), '/');
    assert.match(response.headers.get('set-cookie') ?? '', SESSION_COOKIE_PATTERN);
    assert.equal(loginUsedFlag(db), 1);
    assert.equal((await fetch(`${base}/`, { headers: { cookie: sessionCookieOf(response) } })).status, STATUS_OK);
    assert.equal((await loginPage(base, token)).status, STATUS_UNAUTHORIZED);
    const replay = await login(base, token);
    assert.equal(replay.status, STATUS_UNAUTHORIZED);
    assert.equal(replay.headers.get('set-cookie'), null);
  });
});

test('GET and POST with an expired token are 401 pages', async () => {
  await withServer(async (base, db, setNow) => {
    const token = issueLoginToken(db, NOW);
    setNow(new Date(NOW.getTime() + 10 * 60_000));
    const page = await loginPage(base, token);
    assert.equal(page.status, STATUS_UNAUTHORIZED);
    assert.equal(await page.text(), BAD_LINK_PAGE);
    assert.equal((await login(base, token)).status, STATUS_UNAUTHORIZED);
  });
});

test('GET /login with a malformed token is a 401 page, with no markup echoed', async () => {
  await withServer(async (base) => {
    const page = await loginPage(base, encodeURIComponent('"><script>x</script>'));
    assert.equal(page.status, STATUS_UNAUTHORIZED);
    assert.equal(await page.text(), BAD_LINK_PAGE);
  });
});

test('POST /login refuses non-form and oversized bodies without using up the token', async () => {
  await withServer(async (base, db) => {
    const token = issueLoginToken(db, NOW);
    const json = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ t: token }) });
    assert.equal(json.status, 415);
    const huge = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': FORM_CONTENT_TYPE }, body: `t=${token}&pad=${'a'.repeat(4096)}` });
    assert.equal(huge.status, 413);
    assert.equal(loginUsedFlag(db), 0);
    assert.equal((await login(base, token)).status, STATUS_SEE_OTHER);
  });
});

test('POST /login answers 413 to a body that never ends, without waiting for it', async () => {
  await withServer(async (base, db) => {
    const token = issueLoginToken(db, NOW);
    const { hostname, port } = new URL(base);
    const response = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(port), hostname);
      let received = '';
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('no 413 before the client finished sending')); }, 5000);
      socket.on('data', (data: Buffer) => { received += data.toString('utf8'); });
      socket.on('close', () => { clearTimeout(timer); resolve(received); });
      socket.on('error', () => { /* the server may reset the unread rest of the body */ });
      socket.write(`POST /login HTTP/1.1\r\nhost: ${hostname}\r\ncontent-type: ${FORM_CONTENT_TYPE}\r\ntransfer-encoding: chunked\r\n\r\n`);
      const chunk = `t=${token}&pad=${'a'.repeat(2048)}`;
      socket.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`);
      // Keep sending without ever writing the final chunk, as a slow-body client would.
      const drip = setInterval(() => { if (!socket.destroyed) socket.write('1\r\na\r\n'); }, 20);
      socket.on('close', () => clearInterval(drip));
    });
    assert.match(response, /^HTTP\/1\.1 413 /);
    assert.match(response, /\r\nconnection: close\r\n/i);
    assert.equal(loginUsedFlag(db), 0);
    assert.equal((await login(base, token)).status, STATUS_SEE_OTHER);
  });
});

test('POST to any path but /login stays 404', async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(`${base}/`, { method: 'POST' })).status, 404);
    assert.equal((await fetch(`${base}/api/anything`, { method: 'POST' })).status, 404);
  });
});
