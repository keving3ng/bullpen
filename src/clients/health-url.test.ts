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
  const ok = await healthUrlStatus('vivisualizer', 'https://vivisualizer.keglab.dev/health', fetchReturning(200, seen));
  assert.deepEqual(ok, { service: 'vivisualizer', healthy: true, detail: { source: 'health_url', url: 'https://vivisualizer.keglab.dev/health', status: 200 } });
  assert.deepEqual(seen, ['GET https://vivisualizer.keglab.dev/health redirect=error']);
  assert.equal((await healthUrlStatus('x', 'https://x.example/health', fetchReturning(503, []))).healthy, false);
});

test('a network error throws (a failed check, not a verdict)', async () => {
  const failing = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
  await assert.rejects(healthUrlStatus('x', 'https://x.example/health', failing), /fetch failed/);
});
