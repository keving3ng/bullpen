import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

interface ConcurrencyModule {
  concurrencyArgs(read: (path: string) => string): string[];
}

test('BULLPEN-481: test workers follow the container CPU limit, and node decides when there is none', async () => {
  const url = pathToFileURL(resolve(import.meta.dirname, '../scripts/test-concurrency.mjs')).href;
  const { concurrencyArgs } = await import(url) as ConcurrencyModule;
  const cases: Array<[string, string[]]> = [
    ['200000 100000\n', ['--test-concurrency=2']],
    ['50000 100000\n', ['--test-concurrency=1']],
    ['max 100000\n', []],
  ];
  for (const [text, expected] of cases) assert.deepEqual(concurrencyArgs(() => text), expected, text);
  assert.deepEqual(concurrencyArgs(() => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); }), []);
});
