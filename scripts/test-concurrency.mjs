import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';

const CPU_LIMIT_FILE = '/sys/fs/cgroup/cpu.max';
const MAX_TEST_CONCURRENCY = 4;

function capped(workers) {
  return [`--test-concurrency=${Math.max(1, Math.min(MAX_TEST_CONCURRENCY, workers))}`];
}

export function concurrencyArgs(read = (path) => readFileSync(path, 'utf8'), cores = availableParallelism()) {
  let text;
  try {
    text = read(CPU_LIMIT_FILE);
  } catch (error) {
    if (error.code === 'ENOENT') return capped(cores - 1);
    throw error;
  }
  const [quota, period] = text.trim().split(' ').map(Number);
  if (!(quota > 0 && period > 0)) return capped(cores - 1);
  return capped(Math.floor(quota / period));
}
