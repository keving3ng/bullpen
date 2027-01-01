import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readTestMemory, TEST_HEADROOM_BYTES } from './test-memory.js';

const FULL = String(2 * TEST_HEADROOM_BYTES);
const MIB = 1_048_576;

test('BULLPEN-675: release tests run beside ticket runs only with known free memory, and file cache the kernel can drop counts as free', async () => {
  const cases: Array<[string, Record<string, string>, boolean, number | undefined, RegExp?]> = [
    ['room', { max: String(TEST_HEADROOM_BYTES + MIB), current: String(MIB), stat: 'anon 1' }, true, 3072],
    ['too little', { max: String(TEST_HEADROOM_BYTES), current: String(MIB), stat: 'anon 1' }, false, 3071],
    ['full of clean file cache', { max: FULL, current: FULL, stat: `anon 5\nactive_file ${TEST_HEADROOM_BYTES - MIB}\ninactive_file ${MIB}\nfile_dirty 0` }, true, 3072],
    ['full of cache not yet written to disk', { max: FULL, current: FULL, stat: `active_file ${TEST_HEADROOM_BYTES}\nfile_dirty ${MIB}\nfile_writeback ${MIB}` }, false, 3070],
    ['full of process memory', { max: FULL, current: FULL, stat: `anon ${FULL}\nactive_file 0\ninactive_file 0` }, false, 0],
    ['no limit', { max: 'max', current: '0', stat: '' }, false, undefined, /no readable memory limit/],
    ['no memory.stat', { max: FULL, current: '0' }, false, undefined, /no .*memory\.stat/],
    ['no cgroup', {}, false, undefined, /no .*memory\.max/],
  ];
  for (const [name, files, enough, freeMiB, problem] of cases) {
    const read = async (path: string): Promise<string> => {
      const text = files[path.slice(path.lastIndexOf('.') + 1)];
      if (text === undefined) throw new Error(`no ${path}`);
      return text;
    };
    const memory = await readTestMemory(read);
    assert.deepEqual([memory.enough, memory.freeMiB], [enough, freeMiB], name);
    assert.match(memory.problem ?? 'none', problem ?? /^none$/, `${name}: a failed reading says why`);
  }
});
