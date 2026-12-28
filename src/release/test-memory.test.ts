import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasTestMemory, TEST_HEADROOM_BYTES } from './test-memory.js';

test('BULLPEN-675: release tests run beside ticket runs only with known free memory', async () => {
  const cases: Array<[string | undefined, number, boolean]> = [
    [String(TEST_HEADROOM_BYTES + 1000), 1000, true],
    [String(TEST_HEADROOM_BYTES), 1000, false],
    ['max', 0, false],
    [undefined, 0, false],
  ];
  for (const [max, current, expected] of cases) {
    const read = async (path: string): Promise<string> => {
      if (max === undefined) throw new Error('no cgroup');
      return path.endsWith('max') ? max : String(current);
    };
    assert.equal(await hasTestMemory(read), expected, `max ${String(max)}`);
  }
});
