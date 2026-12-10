import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, statSync, symlinkSync } from 'node:fs';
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
    TMPDIR: join(dataDir, 'claude-leon', 'tmp'),
  });
  assert.equal(statSync(join(dataDir, 'claude-leon', 'tmp')).mode & 0o777, 0o700);
  assert.equal(existsSync(join(dataDir, 'claude-leon')), true);
});

test('prepareLeonEnv requires PATH and HOME', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-leon-'));
  assert.throws(() => prepareLeonEnv({ oauthToken: 't', processEnv: { PATH: '/usr/bin' }, dataDir }), /HOME is not set/);
});

test('prepareLeonEnv enforces mode 0700 on the config dir, even when it already exists', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-leon-'));
  const configDir = join(dataDir, 'claude-leon');
  mkdirSync(configDir, { mode: 0o755 });
  chmodSync(configDir, 0o755); // BULLPEN-110: under umask 077 the mkdir alone would already give 0700.
  prepareLeonEnv({ oauthToken: 't', processEnv: { PATH: '/usr/bin', HOME: '/root' }, dataDir });
  assert.equal(statSync(configDir).mode & 0o777, 0o700);
  const freshDir = mkdtempSync(join(tmpdir(), 'bullpen-leon-'));
  prepareLeonEnv({ oauthToken: 't', processEnv: { PATH: '/usr/bin', HOME: '/root' }, dataDir: freshDir });
  assert.equal(statSync(join(freshDir, 'claude-leon')).mode & 0o777, 0o700);
});

test('prepareLeonEnv refuses a symlinked config dir and leaves the target mode alone', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-leon-'));
  const target = mkdtempSync(join(tmpdir(), 'bullpen-leon-target-'));
  chmodSync(target, 0o755);
  symlinkSync(target, join(dataDir, 'claude-leon'));
  assert.throws(() => prepareLeonEnv({ oauthToken: 't', processEnv: { PATH: '/usr/bin', HOME: '/root' }, dataDir }));
  assert.equal(statSync(target).mode & 0o777, 0o755);
});

test('prepareLeonEnv forces an existing TMPDIR to 0700 and refuses a symlinked one', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-leon-'));
  mkdirSync(join(dataDir, 'claude-leon', 'tmp'), { recursive: true, mode: 0o755 });
  chmodSync(join(dataDir, 'claude-leon', 'tmp'), 0o755); // BULLPEN-110: exact starting mode regardless of the umask.
  prepareLeonEnv({ oauthToken: 't', processEnv: { PATH: '/usr/bin', HOME: '/root' }, dataDir });
  assert.equal(statSync(join(dataDir, 'claude-leon', 'tmp')).mode & 0o777, 0o700);

  const linked = mkdtempSync(join(tmpdir(), 'bullpen-leon-'));
  const target = mkdtempSync(join(tmpdir(), 'bullpen-leon-target-'));
  chmodSync(target, 0o755);
  mkdirSync(join(linked, 'claude-leon'));
  symlinkSync(target, join(linked, 'claude-leon', 'tmp'));
  assert.throws(() => prepareLeonEnv({ oauthToken: 't', processEnv: { PATH: '/usr/bin', HOME: '/root' }, dataDir: linked }), /tmp/);
  assert.equal(statSync(target).mode & 0o777, 0o755);
});
