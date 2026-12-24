import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHealthServer } from '../health.js';
import { handleOwnerCommand } from '../owner-commands.js';
import type { HealthDeps } from '../health.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { ApiRouter } from './api.js';
import { clientAddress } from './client-gate.js';
import { exchangeLoginToken, issueLoginToken, sessionValid } from './sessions.js';
import { WEB_SYNTAX_REPLY } from '../web-command.js';

// BULLPEN-89 (Kevin's directive #23): the page is open on the home network, but the chat needs a session from a
// one-time /web link. These tests cover that login: the link, the sign-in page, the session and its expiry.

const NOW = new Date('2026-12-03T19:00:00Z');
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const LATER = (ms: number): Date => new Date(NOW.getTime() + ms);
const STATUS_OK = 200;
const STATUS_SEE_OTHER = 303;
const STATUS_UNAUTHORIZED = 401;
const STATUS_FORBIDDEN = 403;
const BAD_LINK_PAGE = "This login link is invalid, used or expired. Send /web to Leon's bot for a new one.\n";
const SESSION_COOKIE_PATTERN = /^bullpen_session=[0-9a-f]{64}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200$/;
/** The test gate refuses this forwarded address (the real gate is tested in client-gate.test.ts). */
const REFUSED_CLIENT = '172.27.0.2';
const FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded';

type Db = ReturnType<typeof openDatabase>;

async function withServer(run: (base: string, db: Db, setNow: (at: Date) => void) => Promise<void>): Promise<void> {
  const db = openDatabase(':memory:');
  let now = NOW;
  const clock = (): Date => now;
  const api = new ApiRouter({ db, redactor: new Redactor(), now: clock, activeRuns: () => [], usage: () => ({ band: 'daytime', windows: [], pausedUntil: undefined, pauseReason: undefined, lastDecision: undefined, telemetry: { state: 'normal' as const, detail: '' } }), apiCredit: () => ({ window: { key: '', from: '', to: '' }, spentUsd: 0, capUsd: 0 }), liveSettings: () => '', serviceKeys: [], tz: 'America/Toronto', history: () => undefined });
  const web = { publicOrigin: '', allowClient: (req: IncomingMessage) => clientAddress(req) !== REFUSED_CLIENT, auth: { db, now: clock }, api };
  const deps: HealthDeps = { startedAt: NOW.getTime(), isDbOk: () => true, lastPollOkAt: () => undefined, lastSchedulerTickAt: () => undefined, now: () => now.getTime(), web };
  const server = createHealthServer(deps);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  web.publicOrigin = `http://127.0.0.1:${port}`;
  try {
    await run(web.publicOrigin, db, (at) => { now = at; });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** POST /login with the form body the sign-in page submits. */
async function login(base: string, token: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': FORM_CONTENT_TYPE, ...headers }, body: `t=${token}` });
}

async function loginPage(base: string, token: string): Promise<Response> {
  return fetch(`${base}/login?t=${token}`, { redirect: 'manual' });
}

function loginUsedFlag(db: Db): unknown {
  return db.prepare("SELECT used FROM web_sessions WHERE kind = 'login'").get()?.['used'];
}

function sessionCookieOf(response: Response): string {
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

async function chatStatus(base: string, cookie: string): Promise<number> {
  return (await fetch(`${base}/api/chat`, { headers: { cookie } })).status;
}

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

test('POST /login sets the session cookie, redirects to /, opens the chat, and the token is then used up', async () => {
  await withServer(async (base, db) => {
    const token = issueLoginToken(db, NOW);
    const response = await login(base, token);
    assert.equal(response.status, STATUS_SEE_OTHER);
    assert.equal(response.headers.get('location'), '/');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.match(response.headers.get('set-cookie') ?? '', SESSION_COOKIE_PATTERN);
    assert.equal(loginUsedFlag(db), 1);
    assert.equal(await chatStatus(base, sessionCookieOf(response)), STATUS_OK);
    assert.equal((await loginPage(base, token)).status, STATUS_UNAUTHORIZED);
    const replay = await login(base, token);
    assert.equal(replay.status, STATUS_UNAUTHORIZED);
    assert.equal(replay.headers.get('set-cookie'), null);
  });
});

test('BULLPEN-89: POST /login needs the public Host and an allowed client, and refusing it leaves the token unused', async () => {
  await withServer(async (base, db) => {
    const token = issueLoginToken(db, NOW);
    const refusedClient = await login(base, token, { 'x-forwarded-for': REFUSED_CLIENT });
    assert.equal(refusedClient.status, STATUS_FORBIDDEN);
    assert.equal(refusedClient.headers.get('set-cookie'), null);
    assert.equal(loginUsedFlag(db), 0);
    assert.equal((await login(base, token)).status, STATUS_SEE_OTHER);
    for (const path of ['/', '/api/events']) assert.equal((await fetch(`${base}${path}`, { method: 'POST' })).status, 404, `POST ${path}`);
  });
});

test('missing, bad, malformed and expired login tokens get the 401 page on GET and POST, with no markup echoed', async () => {
  await withServer(async (base, db, setNow) => {
    assert.equal((await fetch(`${base}/login`, { redirect: 'manual' })).status, STATUS_UNAUTHORIZED);
    assert.equal((await login(base, 'nope')).status, STATUS_UNAUTHORIZED);
    const markup = await loginPage(base, encodeURIComponent('"><script>x</script>'));
    assert.equal(markup.status, STATUS_UNAUTHORIZED);
    assert.equal(await markup.text(), BAD_LINK_PAGE);
    const token = issueLoginToken(db, NOW);
    setNow(LATER(10 * MINUTE_MS));
    const page = await loginPage(base, token);
    assert.equal(page.status, STATUS_UNAUTHORIZED);
    assert.equal(await page.text(), BAD_LINK_PAGE);
    assert.equal((await login(base, token)).status, STATUS_UNAUTHORIZED);
  });
});

test('a chat session ends after 12 hours', async () => {
  await withServer(async (base, db, setNow) => {
    const cookie = sessionCookieOf(await login(base, issueLoginToken(db, NOW)));
    setNow(LATER(12 * HOUR_MS - 1));
    assert.equal(await chatStatus(base, cookie), STATUS_OK);
    setNow(LATER(12 * HOUR_MS));
    assert.equal(await chatStatus(base, cookie), STATUS_UNAUTHORIZED);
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
    const { hostname, port, host } = new URL(base);
    const response = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(port), hostname);
      let received = '';
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('no 413 before the client finished sending')); }, 5000);
      socket.on('data', (data: Buffer) => { received += data.toString('utf8'); });
      socket.on('close', () => { clearTimeout(timer); resolve(received); });
      socket.on('error', () => { /* the server may reset the unread rest of the body */ });
      socket.write(`POST /login HTTP/1.1\r\nhost: ${host}\r\ncontent-type: ${FORM_CONTENT_TYPE}\r\ntransfer-encoding: chunked\r\n\r\n`);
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

test('login tokens are single-use and last 10 minutes; a session lasts 12 hours', () => {
  const db = openDatabase(':memory:');
  const token = issueLoginToken(db, NOW);
  assert.notEqual(exchangeLoginToken(db, token, NOW), undefined);
  assert.equal(exchangeLoginToken(db, token, NOW), undefined);
  assert.equal(exchangeLoginToken(db, issueLoginToken(db, NOW), LATER(10 * MINUTE_MS)), undefined);
  const sessionId = exchangeLoginToken(db, issueLoginToken(db, NOW), LATER(10 * MINUTE_MS - 1)) ?? '';
  assert.equal(sessionValid(db, `bullpen_session=${sessionId}`, LATER(12 * HOUR_MS - 2)), true);
  assert.equal(sessionValid(db, `bullpen_session=${sessionId}`, LATER(10 * MINUTE_MS + 12 * HOUR_MS)), false);
});

test('forged cookies, lookalike names and login tokens are not sessions; any valid bullpen_session cookie is', () => {
  const db = openDatabase(':memory:');
  const token = issueLoginToken(db, NOW);
  const sessionId = exchangeLoginToken(db, issueLoginToken(db, NOW), NOW) ?? '';
  for (const header of [`bullpen_session=${'f'.repeat(64)}`, `bullpen_session=${token}`, `xbullpen_session=${sessionId}`, 'bullpen_session=', 'nothing', undefined]) {
    assert.equal(sessionValid(db, header, NOW), false, String(header));
  }
  assert.equal(sessionValid(db, `other=1; bullpen_session=${'b'.repeat(64)}; bullpen_session=${sessionId}`, NOW), true);
});

test('only SHA-256 hashes are stored', () => {
  const db = openDatabase(':memory:');
  const token = issueLoginToken(db, NOW);
  const sessionId = exchangeLoginToken(db, token, NOW) ?? '';
  const stored = db.prepare('SELECT id_hash FROM web_sessions').all().map((row) => String(row['id_hash']));
  assert.equal(stored.length, 2);
  for (const secret of [token, sessionId]) {
    assert.equal(stored.includes(secret), false);
    assert.equal(stored.includes(createHash('sha256').update(secret).digest('hex')), true);
  }
});

test('a session survives a restart (same database reopened)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-web-'));
  try {
    const file = join(dir, 'bullpen.db');
    const first = openDatabase(file);
    const sessionId = exchangeLoginToken(first, issueLoginToken(first, NOW), NOW) ?? '';
    first.close();
    const second = openDatabase(file);
    assert.equal(sessionValid(second, `bullpen_session=${sessionId}`, LATER(HOUR_MS)), true);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('expired rows are cleaned when a token is issued, not when one is exchanged', () => {
  const db = openDatabase(':memory:');
  issueLoginToken(db, NOW);
  exchangeLoginToken(db, 'a'.repeat(64), LATER(20 * MINUTE_MS));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM web_sessions').get()?.['n'], 1);
  issueLoginToken(db, LATER(20 * MINUTE_MS));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM web_sessions').get()?.['n'], 1);
});

const PUBLIC_URL = 'https://bullpen.example.test';
const LINK_PATTERN = /^Bullpen is at https:\/\/bullpen\.example\.test\nTo see the chat there too, open https:\/\/bullpen\.example\.test\/login\?t=([0-9a-f]{64}) within 10 minutes\.$/;

function setupWebCommand(): { db: Db; send(text: string): Promise<string | undefined> } {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const web = { publicUrl: PUBLIC_URL, now: () => NOW };
  return { db, send: async (text) => handleOwnerCommand(db, redactor, text, undefined, undefined, web) };
}

test('BULLPEN-89: /web replies with the address and a one-time chat login link that exchanges for a session', async () => {
  const s = setupWebCommand();
  const reply = await s.send('/web');
  const token = LINK_PATTERN.exec(reply ?? '')?.[1];
  assert.notEqual(token, undefined);
  assert.notEqual(exchangeLoginToken(s.db, token ?? '', NOW), undefined);
});

test('/web issues a different token each time', async () => {
  const s = setupWebCommand();
  assert.notEqual(await s.send('/web'), await s.send('/web'));
});

test('/web works only as the exact owner command', async () => {
  const s = setupWebCommand();
  assert.equal(await s.send('/web please'), WEB_SYNTAX_REPLY);
  assert.equal(await s.send('/WEB'), WEB_SYNTAX_REPLY);
  assert.equal(await s.send(' /web'), WEB_SYNTAX_REPLY);
  assert.equal(await s.send('send me /web'), undefined);
  assert.equal(await s.send('/webinar'), undefined);
  const count = s.db.prepare('SELECT COUNT(*) AS n FROM web_sessions').get();
  assert.equal(count?.['n'], 0);
});
