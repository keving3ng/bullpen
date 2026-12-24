import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderWithRecommendation } from './recommendation.js';

test('the recommended option is shown first; an unusable recommendation is rejected (not sent)', () => {
  const cases: Array<[string, number | undefined, string | undefined, ReturnType<typeof orderWithRecommendation>]> = [
    ['the recommended option moves first', 1, 'It is simpler.', { options: ['SQLite', 'Postgres'], recommended: { option: 'SQLite', reason: 'It is simpler.' } }],
    ['no index', undefined, 'Why.', undefined],
    ['index past the options', 5, 'Why.', undefined],
    ['empty reason', 0, '   ', undefined],
    ['reason on two lines', 0, 'a\nb', undefined],
  ];
  for (const [name, index, reason, expected] of cases) {
    assert.deepEqual(orderWithRecommendation(['Postgres', 'SQLite'], index, reason), expected, name);
  }
});
