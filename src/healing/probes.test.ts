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
  assert.deepEqual(await cgroupMemoryUsage(files({ 'memory.max': '100', 'memory.current': '90', 'memory.stat': 'inactive_file 0\n' })), { usedBytes: 90, limitBytes: 100 }, 'no file cache');
});

test('BULLPEN-737: a memory or disk reading that fails or makes no sense is an error, never an empty answer', async () => {
  const cases: Array<[string, () => Promise<unknown>, RegExp]> = [
    ['no memory.max', () => cgroupMemoryUsage(files({})), /^could not check memory: ENOENT$/],
    ['no memory.current', () => cgroupMemoryUsage(files({ 'memory.max': '100' })), /^could not check memory: ENOENT$/],
    ['garbled limit', () => cgroupMemoryUsage(files({ 'memory.max': '', 'memory.current': '90' })), /^could not check memory: memory\.max is not a size$/],
    ['empty current', () => cgroupMemoryUsage(files({ 'memory.max': '100', 'memory.current': '\n' })), /^could not check memory: memory\.current is not a size$/],
    ['missing volume', () => diskUsage('/definitely/not/here'), /^could not check disk: ENOENT/],
  ];
  for (const [label, read, message] of cases) await assert.rejects(read, { message }, label);
});

test('BULLPEN-852: a memory.stat that is missing or incomplete is an error, never file cache counted as used memory', async () => {
  const unusable = /^could not check memory: memory\.stat has no usable inactive_file$/;
  const cases: Array<[string, Record<string, string>, RegExp]> = [
    ['no memory.stat', {}, /^could not check memory: ENOENT$/],
    ['empty', { 'memory.stat': '' }, unusable],
    ['no inactive_file line', { 'memory.stat': 'anon 1\nactive_file 5\n' }, unusable],
    ['inactive_file without a value', { 'memory.stat': 'inactive_file \nactive_file 5\n' }, unusable],
    ['garbled inactive_file', { 'memory.stat': 'inactive_file x\n' }, unusable],
    ['inactive_file cut off inside its number', { 'memory.stat': 'anon 1\ninactive_file 8' }, unusable],
    ['inactive_file too large to be a size', { 'memory.stat': 'inactive_file 99999999999999999999\n' }, unusable],
  ];
  for (const [label, stat, message] of cases) {
    await assert.rejects(cgroupMemoryUsage(files({ 'memory.max': '100', 'memory.current': '95', ...stat })), { message }, label);
  }
});

test('diskUsage reads the volume of a directory', async () => {
  const usage = await diskUsage(tmpdir());
  assert.ok(usage.totalBytes > 0 && usage.usedBytes <= usage.totalBytes);
});

test('httpReachable: any answer below 500 is up; 5xx, network errors and timeouts are down', async () => {
  const answer = (status: number) => (async () => new Response('x', { status })) as unknown as typeof fetch;
  assert.equal(await httpReachable('http://wb.test/', answer(200)), true);
  assert.equal(await httpReachable('http://wb.test/', answer(404)), true);
  assert.equal(await httpReachable('http://wb.test/', answer(503)), false);
  assert.equal(await httpReachable('http://wb.test/', (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch), false);
});
