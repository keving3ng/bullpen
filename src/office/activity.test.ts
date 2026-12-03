import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ActivityFlag, whileActive } from './activity.js';

test('the flag is active only while the work runs, including when it throws', async () => {
  const flag = new ActivityFlag();
  assert.equal(flag.isActive(), false);
  let during = false;
  assert.equal(await whileActive(flag, async () => { during = flag.isActive(); return 7; }), 7);
  assert.equal(during, true);
  assert.equal(flag.isActive(), false);
  await assert.rejects(whileActive(flag, async () => { throw new Error('boom'); }));
  assert.equal(flag.isActive(), false);
});
