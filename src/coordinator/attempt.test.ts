import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeSpawnOptions } from './attempt.js';

test('claudeSpawnOptions runs the coordinator as the coord uid/gid when configured', () => {
  const options = claudeSpawnOptions({ cwd: '/data/repos/x', env: { PATH: '/usr/bin' }, user: { uid: 1001, gid: 1002 } });
  assert.equal(options.uid, 1001);
  assert.equal(options.gid, 1002);
  assert.equal(options.cwd, '/data/repos/x');
  assert.deepEqual(options.env, { PATH: '/usr/bin' });
  assert.equal(options.detached, true);
  assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
});

test('claudeSpawnOptions carries no uid/gid when isolation is off', () => {
  const options = claudeSpawnOptions({ cwd: '/w', env: {}, user: undefined });
  assert.equal('uid' in options, false);
  assert.equal('gid' in options, false);
});
