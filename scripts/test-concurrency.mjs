import { readFileSync } from 'node:fs';

const CPU_LIMIT_FILE = '/sys/fs/cgroup/cpu.max';

export function concurrencyArgs(read = (path) => readFileSync(path, 'utf8')) {
  let text;
  try {
    text = read(CPU_LIMIT_FILE);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const [quota, period] = text.trim().split(' ').map(Number);
  if (!(quota > 0 && period > 0)) return [];
  return [`--test-concurrency=${Math.max(1, Math.floor(quota / period))}`];
}
