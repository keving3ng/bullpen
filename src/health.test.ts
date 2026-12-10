import assert from 'node:assert/strict';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createHealthServer } from './health.js';
import type { HealthDeps } from './health.js';
import { openDatabase } from './store/db.js';
import { Redactor } from './store/redact.js';
import type { PeerAccess } from './web/connection-guard.js';

const NOW_MS = 1_000_000;

async function withServer(deps: HealthDeps, run: (base: string) => Promise<void>): Promise<void> {
  const server = createHealthServer(deps);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('healthz is 200 when the database is ok and 503 when not', async () => {
  let dbOk = true;
  const deps: HealthDeps = { startedAt: NOW_MS, isDbOk: () => dbOk, lastPollOkAt: () => undefined, lastSchedulerTickAt: () => undefined, now: () => NOW_MS };
  await withServer(deps, async (base) => {
    const ok = await fetch(`${base}/healthz`);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true });
    dbOk = false;
    assert.equal((await fetch(`${base}/healthz`)).status, 503);
  });
});

test('BULLPEN-89 (directive #23): a peer the connection guard refuses gets no answer at all, not even /healthz', async () => {
  const peers: (string | undefined)[] = [];
  let access: PeerAccess = 'none';
  const allowConnection = (peer: string | undefined): PeerAccess => { peers.push(peer); return access; };
  const deps: HealthDeps = { startedAt: NOW_MS, isDbOk: () => true, lastPollOkAt: () => undefined, lastSchedulerTickAt: () => undefined, now: () => NOW_MS, allowConnection };
  await withServer(deps, async (base) => {
    await assert.rejects(fetch(`${base}/healthz`));
    assert.match(peers[0] ?? '', /127\.0\.0\.1$/);
    access = 'all';
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
  });
});

/** Writes raw bytes on one connection and returns everything the server answered before it closed. */
function exchange(base: string, raw: string): Promise<string> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve) => {
    let answered = '';
    const socket = connect(Number(port), hostname, () => socket.write(raw));
    socket.on('data', (chunk) => { answered += String(chunk); });
    socket.on('error', () => undefined);
    socket.on('close', () => resolve(answered));
    socket.setTimeout(2_000, () => socket.destroy());
  });
}

test('release fix: another container reaches only botkit\'s routes, checked on every request of a connection', async () => {
  const db = openDatabase(':memory:');
  const botkit = { db, redactor: new Redactor(), token: async () => 'botkit-test-token', replies: {} as never, now: () => new Date() };
  const deps: HealthDeps = { startedAt: NOW_MS, isDbOk: () => true, lastPollOkAt: () => undefined, lastSchedulerTickAt: () => undefined, now: () => NOW_MS, botkit, allowConnection: () => 'botkit',
    web: { publicOrigin: 'http://bullpen:8410', allowClient: () => true, auth: { db, now: () => new Date() }, stream: {} as never } };
  const get = (target: string, extra = ''): string => `GET ${target} HTTP/1.1\r\nHost: bullpen:8410\r\n${extra}\r\n`;
  const outbox = get('/internal/botkit/outbox', 'Authorization: Bearer botkit-test-token\r\n');
  await withServer(deps, async (base) => {
    assert.match(await exchange(base, get('/internal/botkit/outbox', 'Connection: close\r\n')), /^HTTP\/1\.1 401 /, 'the bearer check stays');
    // A second request on the same connection (pipelined) gets nothing: one answer, then the socket is gone.
    for (const next of ['/healthz', '/api/chat']) {
      const answered = await exchange(base, outbox + get(next));
      assert.equal(answered.match(/HTTP\/1\.1 \d+/g)?.length ?? 0, answered === '' ? 0 : 1, next);
      assert.doesNotMatch(answered, /"ok":true|login_required/, next);
    }
    const refused = [
      '/healthz', '/readyz', '/', '/api/events', '/internal/botkit/../../api/chat', '/internal/botkit/%2e%2e/%2e%2e/api/chat',
      '/internal/botkit%2Foutbox', '//internal/botkit/outbox', '/internal/botkit/outbox?x=1', 'http://bullpen:8410/internal/botkit/outbox',
    ];
    for (const target of refused) assert.equal(await exchange(base, get(target)), '', target);
    assert.equal(await exchange(base, get('/api/stream', 'Connection: Upgrade\r\nUpgrade: websocket\r\n')), '', 'upgrade');
  });
  db.close();
});

test('readyz is 503 until Telegram has polled recently, then 200, then 503 when stale', async () => {
  let polledAt: number | undefined;
  let now = NOW_MS;
  const deps: HealthDeps = { startedAt: NOW_MS, isDbOk: () => true, lastPollOkAt: () => polledAt, lastSchedulerTickAt: () => now, now: () => now };
  await withServer(deps, async (base) => {
    assert.equal((await fetch(`${base}/readyz`)).status, 503);
    polledAt = NOW_MS;
    now = NOW_MS + 119_000;
    assert.equal((await fetch(`${base}/readyz`)).status, 200);
    now = NOW_MS + 120_000;
    assert.equal((await fetch(`${base}/readyz`)).status, 503);
  });
});

test('readyz 503 when scheduler tick is stale', async () => {
  let tickedAt: number | undefined;
  let now = NOW_MS;
  const deps: HealthDeps = { startedAt: NOW_MS, isDbOk: () => true, lastPollOkAt: () => now, lastSchedulerTickAt: () => tickedAt, now: () => now };
  await withServer(deps, async (base) => {
    assert.equal((await fetch(`${base}/readyz`)).status, 503);
    tickedAt = NOW_MS;
    now = NOW_MS + 179_000;
    assert.equal((await fetch(`${base}/readyz`)).status, 200);
    now = NOW_MS + 180_000;
    assert.equal((await fetch(`${base}/readyz`)).status, 503);
  });
});

test('other paths and methods are 404', async () => {
  const deps: HealthDeps = { startedAt: NOW_MS, isDbOk: () => true, lastPollOkAt: () => NOW_MS, lastSchedulerTickAt: () => NOW_MS, now: () => NOW_MS };
  await withServer(deps, async (base) => {
    assert.equal((await fetch(`${base}/`)).status, 404);
    assert.equal((await fetch(`${base}/healthz`, { method: 'POST' })).status, 404);
  });
});

test('readyz?deep=1 reports the signals in epoch ms, with the same verdict as readyz', async () => {
  let polledAt: number | undefined;
  const tickAt = NOW_MS - 1_000;
  const deps: HealthDeps = { startedAt: NOW_MS - 60_000, isDbOk: () => true, lastPollOkAt: () => polledAt, lastSchedulerTickAt: () => tickAt, now: () => NOW_MS };
  await withServer(deps, async (base) => {
    const before = await fetch(`${base}/readyz?deep=1`);
    assert.equal(before.status, 503);
    assert.deepEqual(await before.json(), { ready: false, started_at: NOW_MS - 60_000, last_scheduler_tick_at: tickAt, last_poll_ok_at: null });
    polledAt = NOW_MS - 2_000;
    const after = await fetch(`${base}/readyz?deep=1`);
    assert.equal(after.status, 200);
    assert.deepEqual(await after.json(), { ready: true, started_at: NOW_MS - 60_000, last_scheduler_tick_at: tickAt, last_poll_ok_at: NOW_MS - 2_000 });
    // Plain readyz keeps its small body; other query strings still route by path.
    assert.deepEqual(await (await fetch(`${base}/readyz`)).json(), { ready: true });
    assert.deepEqual(await (await fetch(`${base}/readyz?deep=0`)).json(), { ready: true });
    assert.equal((await fetch(`${base}/healthz?x=1`)).status, 200);
    assert.equal((await fetch(`${base}/readyzz?deep=1`)).status, 404);
  });
});

test('readyz?deep=1 leaves jobs out instead of crashing when the job query throws', async () => {
  const deps: HealthDeps = {
    startedAt: NOW_MS, isDbOk: () => true, lastPollOkAt: () => NOW_MS, lastSchedulerTickAt: () => NOW_MS, now: () => NOW_MS,
    jobReports: () => { throw new Error('database is not open'); },
  };
  await withServer(deps, async (base) => {
    const response = await fetch(`${base}/readyz?deep=1`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ready: true, started_at: NOW_MS, last_scheduler_tick_at: NOW_MS, last_poll_ok_at: NOW_MS });
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
  });
});

test('the Dockerfile builds from source, tests in a separate stage, and ships only the build stage', async () => {
  const { readFile } = await import('node:fs/promises');
  // dist/health.test.js -> repo root (the build stage copies the Dockerfile in for this test).
  const dockerfile = await readFile(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^RUN npm ci$/m);
  // build compiles without ever seeing test/; test runs the suite in its own stage.
  const build = stageBody(dockerfile, 'build');
  const testStage = stageBody(dockerfile, 'test');
  assert.match(build, /^RUN npm run build$/m);
  assert.doesNotMatch(build, /test/);
  assert.match(testStage, /^RUN npm test$/m);
  // The final image takes code only from build, and only a marker from test (so a failing test fails the build).
  assert.match(dockerfile, /^COPY --from=build \/src\/dist \.\/dist$/m);
  assert.match(dockerfile, /^COPY --from=build \/src\/node_modules \.\/node_modules$/m);
  assert.match(dockerfile, /^COPY --from=test \/tmp\/tests-passed \/tmp\/tests-passed$/m);
  assert.equal((dockerfile.match(/--from=test/g) ?? []).length, 1);
  assert.doesNotMatch(dockerfile, /^COPY dist /m);
});

test('a malformed request target gets a 404 and the server keeps serving', async () => {
  const { request } = await import('node:http');
  const deps: HealthDeps = { startedAt: NOW_MS, isDbOk: () => true, lastPollOkAt: () => NOW_MS, lastSchedulerTickAt: () => NOW_MS, now: () => NOW_MS };
  await withServer(deps, async (base) => {
    const { port } = new URL(base);
    for (const path of ['//[', '//:', '/%zz?deep=%', 'http://[::1']) {
      const status = await new Promise<number>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port: Number(port), path, method: 'GET' }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
        req.on('error', reject);
        req.end();
      });
      assert.equal(status, 404, path);
    }
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
  });
});

/** The lines of one named stage (`FROM ... AS <name>` up to the next FROM). */
function stageBody(dockerfile: string, name: string): string {
  const start = dockerfile.search(new RegExp(`^FROM .* AS ${name}$`, 'm'));
  assert.ok(start >= 0, `stage ${name} missing`);
  const rest = dockerfile.slice(start + 1);
  const next = rest.search(/^FROM /m);
  return next === -1 ? rest : rest.slice(0, next);
}

test('BULLPEN-153: readyz and deep readyz report the GitHub credential state without failing readiness', async () => {
  const deps: HealthDeps = { startedAt: NOW_MS, isDbOk: () => true, lastPollOkAt: () => NOW_MS, lastSchedulerTickAt: () => NOW_MS, now: () => NOW_MS, githubCredential: () => 'rejected' };
  await withServer(deps, async (base) => {
    for (const path of ['/readyz', '/readyz?deep=1']) {
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, 200, path);
      assert.equal(((await response.json()) as { github_credential?: string }).github_credential, 'rejected', path);
    }
  });
});
