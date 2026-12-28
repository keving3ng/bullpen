import { readFile } from 'node:fs/promises';

const CGROUP_MEMORY_MAX = '/sys/fs/cgroup/memory.max';
const CGROUP_MEMORY_CURRENT = '/sys/fs/cgroup/memory.current';
const BYTES_PER_GIB = 1_073_741_824;
export const TEST_HEADROOM_BYTES = 3 * BYTES_PER_GIB;

export async function hasTestMemory(read: (path: string) => Promise<string> = (path) => readFile(path, 'utf8')): Promise<boolean> {
  try {
    const [max, current] = await Promise.all([read(CGROUP_MEMORY_MAX), read(CGROUP_MEMORY_CURRENT)]);
    return Number(max.trim()) - Number(current.trim()) >= TEST_HEADROOM_BYTES;
  } catch {
    return false;
  }
}
