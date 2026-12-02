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
  const deps: HealthDeps = { isDbOk: () => dbOk, lastPollOkAt: () => undefined, lastSchedulerTickAt: () => undefined, now: () => NOW_MS };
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
  const deps: HealthDeps = { isDbOk: () => true, lastPollOkAt: () => polledAt, lastSchedulerTickAt: () => now, now: () => now };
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
  const deps: HealthDeps = { isDbOk: () => true, lastPollOkAt: () => now, lastSchedulerTickAt: () => tickedAt, now: () => now };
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
  const deps: HealthDeps = { isDbOk: () => true, lastPollOkAt: () => NOW_MS, lastSchedulerTickAt: () => NOW_MS, now: () => NOW_MS };
  await withServer(deps, async (base) => {
    assert.equal((await fetch(`${base}/`)).status, 404);
    assert.equal((await fetch(`${base}/healthz`, { method: 'POST' })).status, 404);
  });
});
