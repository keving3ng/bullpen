import { everyUntilAborted } from '../async.js';
import { readTreeCpuMs } from '../coordinator/resource-guard.js';

const SAMPLE_EVERY_MS = 2000;

export interface ProcessCpu {
  watch: (pid: number) => void;
  spentMs: () => number | undefined;
}

export function processCpu(sampleEveryMs = SAMPLE_EVERY_MS, read: (pid: number) => Promise<number | undefined> = readTreeCpuMs): ProcessCpu {
  const ended = new AbortController();
  let highest: number | undefined;
  let reading = false;
  const sample = async (pid: number): Promise<void> => {
    if (reading) return;
    reading = true;
    try {
      const spent = await read(pid);
      if (spent !== undefined) highest = Math.max(highest ?? 0, spent);
    } catch (error) {
      highest = undefined;
      ended.abort(error);
    } finally {
      reading = false;
    }
  };
  return {
    watch: (pid) => everyUntilAborted(sampleEveryMs, ended.signal, () => void sample(pid)),
    spentMs: () => {
      ended.abort();
      return highest;
    },
  };
}
