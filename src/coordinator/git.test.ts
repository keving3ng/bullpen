import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGitRunner, gitExecOptions } from './git.js';
import { buildGitAuthEnv, GITHUB_CREDENTIAL_HELPER } from './env.js';

test('createGitRunner passes the extra env so git sees the credential helper config', async () => {
  const git = createGitRunner();
  const cwd = mkdtempSync(join(tmpdir(), 'bullpen-git-'));
  const result = await git(['config', '--get', 'credential.https://github.com.helper'], cwd, buildGitAuthEnv('tok-value-123'));
  assert.equal(result.code, 0);
  assert.equal(result.stdout.trim(), GITHUB_CREDENTIAL_HELPER);
});

test('createGitRunner without extra env has no helper configured', async () => {
  const git = createGitRunner();
  const cwd = mkdtempSync(join(tmpdir(), 'bullpen-git-'));
  const result = await git(['config', '--get', 'credential.https://github.com.helper'], cwd);
  assert.notEqual(result.code, 0);
});

test('gitExecOptions runs git as the coord uid/gid with no readable global or system config when configured', () => {
  const options = gitExecOptions('/data/repos/x', { GITHUB_TOKEN: 't' }, { user: { uid: 1001, gid: 1002 } });
  assert.equal(options.uid, 1001);
  assert.equal(options.gid, 1002);
  assert.equal(options.cwd, '/data/repos/x');
  assert.equal(options.env?.['HOME'], '/nonexistent');
  assert.equal(options.env?.['GIT_CONFIG_GLOBAL'], '/dev/null');
  assert.equal(options.env?.['GIT_CONFIG_NOSYSTEM'], '1');
  assert.equal(options.env?.['GITHUB_TOKEN'], 't');
  assert.equal(options.env?.['GIT_TERMINAL_PROMPT'], '0');
});

test('gitExecOptions carries no uid/gid and keeps the process HOME when isolation is off', () => {
  const options = gitExecOptions('/w', undefined, {});
  assert.equal('uid' in options, false);
  assert.equal('gid' in options, false);
  assert.equal(options.env?.['HOME'], process.env['HOME']);
});

test('createGitRunner disables hooks with -c core.hooksPath=/dev/null', async () => {
  const git = createGitRunner();
  const cwd = mkdtempSync(join(tmpdir(), 'bullpen-git-'));
  const result = await git(['config', '--get', 'core.hooksPath'], cwd);
  assert.equal(result.stdout.trim(), '/dev/null');
});
