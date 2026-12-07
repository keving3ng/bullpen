import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { cgroupMemoryUsage, diskUsage, httpReachable } from './probes.js';

const files = (map: Record<string, string>) => async (path: string): Promise<string> => {
  const value = map[path.replace('/sys/fs/cgroup/', '')];
  if (value === undefined) throw new Error('ENOENT');
  return value;
};

test('cgroupMemoryUsage: memory.current minus inactive file cache, against memory.max', async () => {
  assert.deepEqual(await cgroupMemoryUsage(files({ 'memory.max': '6442450944\n', 'memory.current': '6000000000\n', 'memory.stat': 'anon 1\ninactive_file 1000000000\nactive_file 5\n' })), { usedBytes: 5_000_000_000, limitBytes: 6_442_450_944 });
  assert.equal(await cgroupMemoryUsage(files({ 'memory.max': 'max\n', 'memory.current': '1' })), undefined, 'no limit');
  assert.equal(await cgroupMemoryUsage(files({})), undefined, 'no cgroup v2');
  assert.deepEqual(await cgroupMemoryUsage(files({ 'memory.max': '100', 'memory.current': '90' })), { usedBytes: 90, limitBytes: 100 }, 'no memory.stat');
});

test('diskUsage reads the volume of a directory', async () => {
  const usage = await diskUsage(tmpdir());
  assert.ok(usage !== undefined && usage.totalBytes > 0 && usage.usedBytes <= usage.totalBytes);
  assert.equal(await diskUsage('/definitely/not/here'), undefined);
});

test('httpReachable: any answer below 500 is up; 5xx, network errors and timeouts are down', async () => {
  const answer = (status: number) => (async () => new Response('x', { status })) as unknown as typeof fetch;
  assert.equal(await httpReachable('http://wb.test/', answer(200)), true);
  assert.equal(await httpReachable('http://wb.test/', answer(404)), true);
  assert.equal(await httpReachable('http://wb.test/', answer(503)), false);
  assert.equal(await httpReachable('http://wb.test/', (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch), false);
});
