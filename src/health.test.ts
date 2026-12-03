import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createHealthServer } from './health.js';
import type { HealthDeps } from './health.js';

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

test('the Dockerfile builds from source and runs the tests in its build stage', async () => {
  const { readFile } = await import('node:fs/promises');
  // dist/health.test.js -> repo root (the build stage copies the Dockerfile in for this test).
  const dockerfile = await readFile(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^FROM node:24-bookworm-slim AS build$/m);
  assert.match(dockerfile, /^RUN npm ci$/m);
  assert.match(dockerfile, /^RUN npm test$/m);
  assert.match(dockerfile, /^COPY --from=build \/src\/dist \.\/dist$/m);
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
