import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createKegClient, KegError } from './keg.js';

interface Recorded { url: string; method: string; headers: Record<string, string> }

function makeFake(status: number, payload: unknown): { fetch: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', headers: { ...(init?.headers as Record<string, string>) } });
    return new Response(JSON.stringify(payload), { status });
  }) as typeof fetch;
  return { fetch: fakeFetch, calls };
}

async function fakeToken(service: string): Promise<string> {
  return `token-for-${service}`;
}

test('serviceStatus sends bearer from getToken and X-Agent', async () => {
  const fake = makeFake(200, { service: 'overpour', observed: { state: 'running' } });
  const client = createKegClient({ baseUrl: 'http://keg.test', agent: 'bullpen-leon', getToken: fakeToken, fetch: fake.fetch });
  const status = await client.serviceStatus('overpour');
  const call = fake.calls[0];
  assert.equal(call?.url, 'http://keg.test/api/services/overpour');
  assert.equal(call?.method, 'GET');
  assert.equal(call?.headers['Authorization'], 'Bearer token-for-overpour');
  assert.equal(call?.headers['X-Agent'], 'bullpen-leon');
  assert.equal(status.service, 'overpour');
  assert.equal(status.healthy, true);
});

test('serviceStatus is unhealthy when container is not running', async () => {
  const fake = makeFake(200, { service: 'overpour', observed: { state: 'exited' } });
  const client = createKegClient({ baseUrl: 'http://keg.test', agent: 'a', getToken: fakeToken, fetch: fake.fetch });
  assert.equal((await client.serviceStatus('overpour')).healthy, false);
});

test('serviceStatus is unhealthy when nothing is observed', async () => {
  const fake = makeFake(200, { service: 'overpour', observed: null });
  const client = createKegClient({ baseUrl: 'http://keg.test', agent: 'a', getToken: fakeToken, fetch: fake.fetch });
  assert.equal((await client.serviceStatus('overpour')).healthy, false);
});

test('serviceStatus throws KegError with status on HTTP failure', async () => {
  const fake = makeFake(403, { error: 'forbidden' });
  const client = createKegClient({ baseUrl: 'http://keg.test', agent: 'a', getToken: fakeToken, fetch: fake.fetch });
  await assert.rejects(client.serviceStatus('overpour'), (error: unknown) => error instanceof KegError && error.status === 403);
});

test('serviceStatus maps network failure to KegError status 0', async () => {
  const failing = (async (): Promise<Response> => { throw new TypeError('fetch failed'); }) as typeof fetch;
  const client = createKegClient({ baseUrl: 'http://keg.test', agent: 'a', getToken: fakeToken, fetch: failing });
  await assert.rejects(client.serviceStatus('overpour'), (error: unknown) => error instanceof KegError && error.status === 0);
});
