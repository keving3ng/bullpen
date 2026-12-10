import { test } from 'node:test';
import assert from 'node:assert/strict';
import { healthUrlStatus } from './health-url.js';

function fetchReturning(status: number, seen: string[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    seen.push(`${init?.method ?? 'GET'} ${String(input)} redirect=${String(init?.redirect)}`);
    return new Response(null, { status });
  }) as typeof fetch;
}

test('200 from the health URL is healthy; anything else is unhealthy; no credential is sent', async () => {
  const seen: string[] = [];
  const ok = await healthUrlStatus('vivisualizer', 'https://vivisualizer.example.test/health', fetchReturning(200, seen));
  assert.deepEqual(ok, { service: 'vivisualizer', healthy: true, detail: { source: 'health_url', url: 'https://vivisualizer.example.test/health', status: 200 } });
  assert.deepEqual(seen, ['GET https://vivisualizer.example.test/health redirect=error']);
  assert.equal((await healthUrlStatus('x', 'https://x.example/health', fetchReturning(503, []))).healthy, false);
});

test('a network error throws (a failed check, not a verdict)', async () => {
  const failing = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
  await assert.rejects(healthUrlStatus('x', 'https://x.example/health', failing), /fetch failed/);
});

function fetchWithBody(status: number, cancel: () => Promise<void>, calls: { cancel: number }): typeof fetch {
  return (async (): Promise<Response> => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode('ok')); } });
    const response = new Response(body, { status });
    const realBody = response.body;
    assert.ok(realBody);
    Object.defineProperty(realBody, 'cancel', { value: async () => { calls.cancel += 1; await cancel(); } });
    return response;
  }) as typeof fetch;
}

test('the probe cancels the response body after reading the status', async () => {
  const calls = { cancel: 0 };
  const result = await healthUrlStatus('x', 'https://x.example/health', fetchWithBody(200, async () => {}, calls));
  assert.equal(calls.cancel, 1);
  assert.deepEqual(result, { service: 'x', healthy: true, detail: { source: 'health_url', url: 'https://x.example/health', status: 200 } });
});

test('a body cancel that throws does not change the result', async () => {
  for (const status of [200, 503]) {
    const calls = { cancel: 0 };
    const result = await healthUrlStatus('x', 'https://x.example/health', fetchWithBody(status, async () => { throw new Error('cancel failed'); }, calls));
    assert.equal(calls.cancel, 1);
    assert.deepEqual(result, { service: 'x', healthy: status === 200, detail: { source: 'health_url', url: 'https://x.example/health', status } });
  }
});
