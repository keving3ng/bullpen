import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGitRunner } from './git.js';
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
