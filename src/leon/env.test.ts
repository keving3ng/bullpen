import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareLeonEnv } from './env.js';

test('prepareLeonEnv passes the token, PATH, HOME and a persistent CLAUDE_CONFIG_DIR it creates', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-leon-'));
  const env = prepareLeonEnv({
    oauthToken: 'oauth-token-value',
    processEnv: { PATH: '/usr/bin', HOME: '/home/bullpen', OTHER: 'nope' },
    dataDir,
  });
  assert.deepEqual(env, {
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token-value',
    PATH: '/usr/bin',
    HOME: '/home/bullpen',
    CLAUDE_CONFIG_DIR: join(dataDir, 'claude-leon'),
  });
  assert.equal(existsSync(join(dataDir, 'claude-leon')), true);
});

test('prepareLeonEnv requires PATH and HOME', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-leon-'));
  assert.throws(() => prepareLeonEnv({ oauthToken: 't', processEnv: { PATH: '/usr/bin' }, dataDir }), /HOME is not set/);
});
