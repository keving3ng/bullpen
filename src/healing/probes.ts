import { readFile, statfs } from 'node:fs/promises';
import { errorMessage } from '../errors.js';
import type { DiskUsage, MemoryUsage } from './conditions.js';

const CGROUP_DIR = '/sys/fs/cgroup';
const PROBE_TIMEOUT_MS = 10_000;
const HTTP_SERVER_ERROR_MIN = 500;

type ReadText = (path: string) => Promise<string>;

const readText: ReadText = (path) => readFile(path, 'utf8');

async function checked<T>(what: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw new Error(`could not check ${what}: ${errorMessage(error)}`, { cause: error });
  }
}

export function cgroupMemoryUsage(read: ReadText = readText): Promise<MemoryUsage | undefined> {
  return checked('memory', async () => {
    const max = (await read(`${CGROUP_DIR}/memory.max`)).trim();
    if (max === 'max') return undefined;
    const limitBytes = Number(max);
    if (!Number.isSafeInteger(limitBytes) || limitBytes <= 0) throw new Error('memory.max is not a size');
    const current = (await read(`${CGROUP_DIR}/memory.current`)).trim();
    const currentBytes = Number(current);
    if (current === '' || !Number.isSafeInteger(currentBytes)) throw new Error('memory.current is not a size');
    const stat = await read(`${CGROUP_DIR}/memory.stat`);
    const inactiveBytes = Number(/^inactive_file (\d+)\n/m.exec(stat)?.[1]);
    if (!Number.isSafeInteger(inactiveBytes)) throw new Error('memory.stat has no usable inactive_file');
    return { usedBytes: Math.max(0, currentBytes - inactiveBytes), limitBytes };
  });
}

export function diskUsage(dir: string): Promise<DiskUsage> {
  return checked('disk', async () => {
    const stats = await statfs(dir);
    const totalBytes = stats.blocks * stats.bsize;
    if (totalBytes <= 0) throw new Error('the volume reports no size');
    return { usedBytes: (stats.blocks - stats.bfree) * stats.bsize, totalBytes };
  });
}

export async function httpReachable(url: string, fetchFn: typeof fetch): Promise<boolean> {
  try {
    const response = await fetchFn(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    await response.body?.cancel().catch(() => undefined);
    return response.status < HTTP_SERVER_ERROR_MIN;
  } catch {
    return false;
  }
}
