import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReviewerEnv } from './reviewer-env.js';

test('the reviewer env is PATH, a temp HOME and config dir, and the Claude credential only', () => {
  const processEnv = {
    PATH: '/usr/bin', HOME: '/data/run/r1/home', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-value', GITHUB_TOKEN: 'gh-value',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '!f', KEG_URL: 'http://keg', KEG_TOKEN_FILE: '/run/keg-token',
    KEG_AGENT: 'a', BULLPEN_MEMORY_PROJECT: '/m', BULLPEN_MEMORY_SHARED: '/s', WORKBENCH_TASK_ID: 'BULLPEN-1', CLAUDE_CONFIG_DIR: '/data/run/r1/home/.claude',
  };
  assert.deepEqual(buildReviewerEnv(processEnv, '/tmp/rev'), {
    HOME: '/tmp/rev', CLAUDE_CONFIG_DIR: '/tmp/rev/.claude', PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-value',
  });
  assert.deepEqual(Object.keys(buildReviewerEnv({ ANTHROPIC_API_KEY: 'key' }, '/tmp/rev')).sort(), ['ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'HOME']);
});
