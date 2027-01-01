import { readFile } from 'node:fs/promises';
import { errorMessage } from '../errors.js';

const CGROUP_DIR = '/sys/fs/cgroup';
const BYTES_PER_MIB = 1_048_576;
export const TEST_HEADROOM_MIB = 3072;
export const TEST_HEADROOM_BYTES = TEST_HEADROOM_MIB * BYTES_PER_MIB;

export interface TestMemory {
  enough: boolean;
  freeMiB?: number;
  problem?: string;
}

function reclaimableBytes(stat: string): number {
  const fields = new Map(stat.split('\n').map((line) => [line.split(' ')[0], Number(line.split(' ')[1])]));
  const bytesOf = (name: string): number => fields.get(name) ?? 0;
  const bytes = bytesOf('active_file') + bytesOf('inactive_file') - bytesOf('file_dirty') - bytesOf('file_writeback');
  return Number.isSafeInteger(bytes) ? Math.max(0, bytes) : 0;
}

export async function readTestMemory(read: (path: string) => Promise<string> = (path) => readFile(path, 'utf8')): Promise<TestMemory> {
  try {
    const [max, current, stat] = await Promise.all(['memory.max', 'memory.current', 'memory.stat'].map((name) => read(`${CGROUP_DIR}/${name}`)));
    const freeBytes = Number(max?.trim()) - Number(current?.trim()) + reclaimableBytes(stat ?? '');
    if (!Number.isSafeInteger(freeBytes)) return { enough: false, problem: 'the container has no readable memory limit' };
    return { enough: freeBytes >= TEST_HEADROOM_BYTES, freeMiB: Math.floor(freeBytes / BYTES_PER_MIB) };
  } catch (error) {
    return { enough: false, problem: errorMessage(error) };
  }
}
