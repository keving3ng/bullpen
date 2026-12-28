import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

interface ConcurrencyModule {
  concurrencyArgs(read: (path: string) => string, cores: number): string[];
}

test('BULLPEN-481: test workers follow the container CPU limit or the core count, never more than 4', async () => {
  const url = pathToFileURL(resolve(import.meta.dirname, '../scripts/test-concurrency.mjs')).href;
  const { concurrencyArgs } = await import(url) as ConcurrencyModule;
  const cases: Array<[string, number, number]> = [
    ['200000 100000\n', 16, 2],
    ['50000 100000\n', 16, 1],
    ['1600000 100000\n', 16, 4],
    ['max 100000\n', 16, 4],
    ['max 100000\n', 3, 2],
    ['max 100000\n', 1, 1],
  ];
  for (const [text, cores, workers] of cases)
    assert.deepEqual(concurrencyArgs(() => text, cores), [`--test-concurrency=${workers}`], `${text}${cores}`);
  const missing = (): string => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); };
  assert.deepEqual(concurrencyArgs(missing, 16), ['--test-concurrency=4']);
});
