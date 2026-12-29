import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tryWithLimit } from './retry-limit.js';
import type { RetryLimit } from './retry-limit.js';

const DOWN = new Error('down');
const fail = async (): Promise<never> => {
  throw DOWN;
};

test('BULLPEN-763: a retry without a limit or a gave-up handler is refused before anything runs', async () => {
  const gaveUp = (): void => {};
  const cases: Array<[string, unknown]> = [
    ['no limit at all', undefined],
    ['no tries', { gaveUp }],
    ['zero tries', { tries: 0, gaveUp }],
    ['endless tries', { tries: Number.POSITIVE_INFINITY, gaveUp }],
    ['no handler', { tries: 3 }],
  ];
  for (const [name, limit] of cases) {
    let ran = false;
    const run = async (): Promise<void> => {
      ran = true;
    };
    await assert.rejects(tryWithLimit({ triesBefore: 0, limit: limit as RetryLimit, isRetryable: () => true, run }), /a retry needs a/, name);
    assert.equal(ran, false, name);
  }
});

test('BULLPEN-763: the gave-up notice comes once, at the limit, and a notice that fails keeps the work for another try', async () => {
  const told: number[] = [];
  let noticeFails = true;
  const limit: RetryLimit = {
    tries: 3,
    gaveUp: (_cause, tries) => {
      if (noticeFails) throw new Error('nobody heard');
      told.push(tries);
    },
  };
  const attempt = (triesBefore: number): ReturnType<typeof tryWithLimit<never>> => tryWithLimit({ triesBefore, limit, isRetryable: () => true, run: fail });
  assert.deepEqual(await attempt(0), { kind: 'again', tries: 1, cause: DOWN });
  assert.deepEqual(await attempt(1), { kind: 'again', tries: 2, cause: DOWN });
  assert.deepEqual(await attempt(2), { kind: 'again', tries: 3, cause: DOWN, unsaid: 'nobody heard' });
  noticeFails = false;
  assert.deepEqual(await attempt(3), { kind: 'gave_up', tries: 4, cause: DOWN });
  assert.deepEqual(told, [4]);
});

test('BULLPEN-763: a refusal that no retry can fix ends at once and is not reported as given up', async () => {
  const gaveUp = (): void => assert.fail('not a give-up');
  assert.deepEqual(await tryWithLimit({ triesBefore: 0, limit: { tries: 1, gaveUp }, isRetryable: () => false, run: fail }), { kind: 'refused', cause: DOWN });
});
