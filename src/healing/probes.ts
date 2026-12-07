import { readFile, statfs } from 'node:fs/promises';
import type { DiskUsage, MemoryUsage } from './conditions.js';

/** BULLPEN-73: the real readers behind the self-check's detectors (replaced by fakes in tests). */

const CGROUP_DIR = '/sys/fs/cgroup';
const PROBE_TIMEOUT_MS = 10_000;
const HTTP_SERVER_ERROR_MIN = 500;

type ReadText = (path: string) => Promise<string>;

const readText: ReadText = (path) => readFile(path, 'utf8');

/**
 * The container's memory in use (cgroup v2 `memory.current` minus `inactive_file` from `memory.stat`: page cache the
 * kernel can drop at once is not pressure) against `memory.max`. Undefined with no limit (`max`) or no cgroup v2.
 */
export async function cgroupMemoryUsage(read: ReadText = readText): Promise<MemoryUsage | undefined> {
  try {
    const max = (await read(`${CGROUP_DIR}/memory.max`)).trim();
    const limitBytes = Number(max);
    if (max === 'max' || !Number.isSafeInteger(limitBytes) || limitBytes <= 0) return undefined;
    const current = Number((await read(`${CGROUP_DIR}/memory.current`)).trim());
    if (!Number.isSafeInteger(current)) return undefined;
    const stat = await read(`${CGROUP_DIR}/memory.stat`).catch(() => '');
    const inactiveLine = stat.split('\n').find((line) => line.startsWith('inactive_file '));
    const inactive = Number(inactiveLine?.split(' ')[1] ?? '0');
    return { usedBytes: Math.max(0, current - (Number.isSafeInteger(inactive) ? inactive : 0)), limitBytes };
  } catch {
    return undefined;
  }
}

/** The data volume's use (statfs): blocks in use against all blocks. Undefined when unreadable. */
export async function diskUsage(dir: string): Promise<DiskUsage | undefined> {
  try {
    const stats = await statfs(dir);
    const totalBytes = stats.blocks * stats.bsize;
    const usedBytes = (stats.blocks - stats.bfree) * stats.bsize;
    return { usedBytes, totalBytes };
  } catch {
    return undefined;
  }
}

/**
 * True when `url` answers with any HTTP status below 500 within 10 s (a 401 or 404 still means the service is up).
 * Sends nothing but a GET with no credentials.
 */
export async function httpReachable(url: string, fetchFn: typeof fetch): Promise<boolean> {
  try {
    const response = await fetchFn(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    await response.body?.cancel().catch(() => undefined);
    return response.status < HTTP_SERVER_ERROR_MIN;
  } catch {
    return false;
  }
}
