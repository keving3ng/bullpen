import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildGitIdentityEnv, buildRunEnv, GITHUB_CREDENTIAL_HELPER } from './env.js';

const IDENTITY = { name: 'Test Committer', email: 'committer@example.invalid' };

const BASE = {
  claudeToken: 'claude-token-value',
  githubToken: 'github-token-value',
  kegUrl: 'https://keg.test',
  kegConnectIp: undefined,
  kegTokenFile: '/data/run/r1/keg-token',
  agent: 'bullpen-coord-overpour-POUR-7',
  ticketId: 'POUR-7',
  resultFile: '/data/run/r1/result.json',
  gitIdentity: IDENTITY,
  processEnv: { PATH: '/usr/bin', HOME: '/home/x', SECRET_THING: 'nope', BAO_SECRET_ID_FILE: '/x' },
};

test('buildRunEnv contains exactly the allowlisted keys', () => {
  const env = buildRunEnv(BASE);
  assert.deepEqual(Object.keys(env).sort(), [
    'BULLPEN_RESULT_FILE', 'CLAUDE_CODE_OAUTH_TOKEN', 'GITHUB_TOKEN', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_NAME',
    'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0',
    'GIT_CONFIG_VALUE_0', 'HOME', 'KEG_AGENT', 'KEG_TOKEN_FILE', 'KEG_URL', 'PATH', 'WORKBENCH_TASK_ID',
  ]);
  assert.equal(env['GIT_CONFIG_COUNT'], '1');
  assert.equal(env['GIT_CONFIG_KEY_0'], 'credential.https://github.com.helper');
  assert.equal(env['GIT_CONFIG_VALUE_0'], GITHUB_CREDENTIAL_HELPER);
  assert.ok(!GITHUB_CREDENTIAL_HELPER.includes('github-token-value'));
  assert.equal(env['WORKBENCH_TASK_ID'], 'POUR-7');
});

test('buildRunEnv gives coordinators the configured git commit identity', () => {
  const env = buildRunEnv(BASE);
  assert.equal(env['GIT_AUTHOR_NAME'], 'Test Committer');
  assert.equal(env['GIT_COMMITTER_NAME'], 'Test Committer');
  assert.equal(env['GIT_AUTHOR_EMAIL'], 'committer@example.invalid');
  assert.equal(env['GIT_COMMITTER_EMAIL'], 'committer@example.invalid');
  assert.deepEqual(buildGitIdentityEnv(IDENTITY), {
    GIT_AUTHOR_NAME: 'Test Committer',
    GIT_AUTHOR_EMAIL: 'committer@example.invalid',
    GIT_COMMITTER_NAME: 'Test Committer',
    GIT_COMMITTER_EMAIL: 'committer@example.invalid',
  });
});

test('buildRunEnv includes KEG_CONNECT_IP only when configured', () => {
  assert.equal(buildRunEnv({ ...BASE, kegConnectIp: '10.0.0.5' })['KEG_CONNECT_IP'], '10.0.0.5');
});
