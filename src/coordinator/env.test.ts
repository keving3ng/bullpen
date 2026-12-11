import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildGitIdentityEnv, buildRunEnv, buildTicketEnv, GITHUB_CREDENTIAL_HELPER, MAX_TICKET_ACCEPTANCE_ENV_CHARS, MAX_TICKET_TITLE_ENV_CHARS } from './env.js';

const IDENTITY = { name: 'Test Committer', email: 'committer@example.invalid' };

const BASE = {
  claudeAuth: { kind: 'oauth', token: 'claude-token-value' } as const,
  githubToken: 'github-token-value',
  kegUrl: 'https://keg.test',
  kegTokenFile: '/data/run/r1/keg-token',
  selfDeployFile: '/data/run/r1/self-deploy.json',
  agent: 'bullpen-coord-overpour-POUR-7',
  ticketId: 'POUR-7',
  resultFile: '/data/run/r1/result.json',
  gitIdentity: IDENTITY,
  coordHome: '/data/coord-home',
  worktreeDir: '/data/repos/overpour--T-1/overpour',
  memoryProjectDir: '/data/memory/projects/overpour',
  memorySharedDir: '/data/memory/shared',
  processEnv: {
    PATH: '/usr/bin', HOME: '/root', SECRET_THING: 'nope', BAO_SECRET_ID_FILE: '/x', BAO_ROLE_ID: 'role', BAO_ADDR: 'http://bao',
    TELEGRAM_OWNER_ID: '1', WORKBENCH_URL: 'http://wb', KEG_TOKEN: 'keg-token-value', CLAUDE_CONFIG_DIR: '/data/claude-leon',
    ANTHROPIC_API_KEY: 'parent-api-key', CLAUDE_CODE_OAUTH_TOKEN: 'parent-oauth-token',
    BULLPEN_BLOG_SCHEDULE: 'days sun 10:00', BULLPEN_BLOG_PUBLISH_URL: 'https://blog.test', BULLPEN_BLOG_PRIVATE_TERMS: 'private-term',
    BULLPEN_TZ: 'America/Toronto', BULLPEN_HEARTBEAT_MINUTES: '30', BULLPEN_ROTATION_WRITES: 'true',
  },
};

test('BULLPEN-142, BULLPEN-145: the self-deploy objected and runtime-settings flags are inherited from Bullpen, other BULLPEN_ vars are not', () => {
  const env = buildRunEnv({ ...BASE, processEnv: { ...BASE.processEnv, BULLPEN_SELF_DEPLOY_OBJECTED: 'on', BULLPEN_RUNTIME_SETTINGS: 'on' } });
  assert.equal(env['BULLPEN_SELF_DEPLOY_OBJECTED'], 'on');
  assert.equal(env['BULLPEN_RUNTIME_SETTINGS'], 'on');
});

test('buildRunEnv contains exactly the allowlisted keys', () => {
  const env = buildRunEnv(BASE);
  assert.deepEqual(Object.keys(env).sort(), [
    'BULLPEN_MEMORY_PROJECT', 'BULLPEN_MEMORY_SHARED', 'BULLPEN_RESULT_FILE', 'BULLPEN_SELF_DEPLOY_FILE', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'GITHUB_TOKEN', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_NAME',
    'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_KEY_2',
    'GIT_CONFIG_KEY_3', 'GIT_CONFIG_KEY_4', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_VALUE_1', 'GIT_CONFIG_VALUE_2', 'GIT_CONFIG_VALUE_3',
    'GIT_CONFIG_VALUE_4', 'HOME', 'KEG_AGENT', 'KEG_TOKEN_FILE', 'KEG_URL', 'PATH', 'WORKBENCH_TASK_ID',
  ]);
  for (const key of ['BULLPEN_TZ', 'BULLPEN_HEARTBEAT_MINUTES', 'BULLPEN_ROTATION_WRITES']) {
    assert.equal(key in env, false, `${key} must not reach the coordinator env`);
  }
  // BULLPEN-62: hardened like Bullpen's own git: planted helpers reset first, then only the GitHub helper.
  assert.equal(env['GIT_CONFIG_COUNT'], '5');
  assert.equal(env['GIT_CONFIG_KEY_0'], 'credential.helper');
  assert.equal(env['GIT_CONFIG_VALUE_0'], '');
  assert.equal(env['GIT_CONFIG_KEY_1'], 'credential.https://github.com.helper');
  assert.equal(env['GIT_CONFIG_VALUE_1'], GITHUB_CREDENTIAL_HELPER);
  assert.equal(env['GIT_CONFIG_VALUE_2'], '/dev/null');
  assert.equal(env['GIT_CONFIG_VALUE_3'], 'false');
  assert.equal(env['GIT_CONFIG_KEY_4'], 'safe.directory');
  assert.equal(env['GIT_CONFIG_VALUE_4'], '/data/repos/overpour--T-1/overpour');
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

test('buildRunEnv gives the coordinator only KEG_URL, KEG_TOKEN_FILE and KEG_AGENT for Keg (normal DNS, no IP override)', () => {
  const kegKeys = Object.keys(buildRunEnv(BASE)).filter((key) => key.startsWith('KEG_')).sort();
  assert.deepEqual(kegKeys, ['KEG_AGENT', 'KEG_TOKEN_FILE', 'KEG_URL']);
});

test('buildRunEnv puts HOME and CLAUDE_CONFIG_DIR under coord-home, never the parent process HOME', () => {
  const env = buildRunEnv(BASE);
  assert.equal(env['HOME'], '/data/coord-home');
  assert.equal(env['CLAUDE_CONFIG_DIR'], '/data/coord-home/.claude');
});

test('buildRunEnv carries no BAO_*, TELEGRAM_*, WORKBENCH_* (except WORKBENCH_TASK_ID) or KEG_TOKEN', () => {
  const env = buildRunEnv(BASE);
  for (const key of Object.keys(env)) {
    assert.ok(!/^(BAO_|TELEGRAM_)/.test(key), `forbidden key ${key}`);
    assert.ok(!key.startsWith('WORKBENCH_') || key === 'WORKBENCH_TASK_ID', `forbidden key ${key}`);
    assert.notEqual(key, 'KEG_TOKEN');
  }
  for (const value of Object.values(env)) {
    assert.ok(!['role', 'keg-token-value', 'http://wb', 'http://bao'].includes(value), `forbidden value ${value}`);
  }
});

test('env holds exactly one claude credential', () => {
  const credentialKeys = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];
  const oauth = buildRunEnv(BASE);
  assert.deepEqual(Object.keys(oauth).filter((key) => credentialKeys.includes(key)), ['CLAUDE_CODE_OAUTH_TOKEN']);
  assert.equal(oauth['CLAUDE_CODE_OAUTH_TOKEN'], 'claude-token-value');

  const apiKey = buildRunEnv({ ...BASE, claudeAuth: { kind: 'api_key', key: 'overflow-key-value' } });
  assert.deepEqual(Object.keys(apiKey).filter((key) => credentialKeys.includes(key)), ['ANTHROPIC_API_KEY']);
  assert.equal(apiKey['ANTHROPIC_API_KEY'], 'overflow-key-value');
  assert.deepEqual(Object.keys(apiKey).sort(), [
    'ANTHROPIC_API_KEY', 'BULLPEN_MEMORY_PROJECT', 'BULLPEN_MEMORY_SHARED', 'BULLPEN_RESULT_FILE', 'BULLPEN_SELF_DEPLOY_FILE', 'CLAUDE_CONFIG_DIR', 'GITHUB_TOKEN', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_NAME',
    'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_KEY_2',
    'GIT_CONFIG_KEY_3', 'GIT_CONFIG_KEY_4', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_VALUE_1', 'GIT_CONFIG_VALUE_2', 'GIT_CONFIG_VALUE_3',
    'GIT_CONFIG_VALUE_4', 'HOME', 'KEG_AGENT', 'KEG_TOKEN_FILE', 'KEG_URL', 'PATH', 'WORKBENCH_TASK_ID',
  ]);
  // BULLPEN-159: OpenRouter's token with its endpoint and ANTHROPIC_API_KEY present but empty; never an OAuth token.
  const openrouter = buildRunEnv({ ...BASE, claudeAuth: { kind: 'openrouter', token: 'openrouter-key-value' } });
  const claudeKeys = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN'];
  assert.deepEqual(Object.fromEntries(Object.entries(openrouter).filter(([key]) => claudeKeys.includes(key))), {
    ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_AUTH_TOKEN: 'openrouter-key-value', ANTHROPIC_API_KEY: '',
  });
  for (const env of [oauth, apiKey, openrouter]) {
    assert.ok(!Object.values(env).includes('parent-api-key'));
    assert.ok(!Object.values(env).includes('parent-oauth-token'));
  }
});

test('run env allowlist includes the two memory vars only', () => {
  const env = buildRunEnv(BASE);
  const memoryKeys = Object.keys(env).filter((key) => /MEMORY/.test(key)).sort();
  assert.deepEqual(memoryKeys, ['BULLPEN_MEMORY_PROJECT', 'BULLPEN_MEMORY_SHARED']);
  assert.equal(env['BULLPEN_MEMORY_PROJECT'], '/data/memory/projects/overpour');
  assert.equal(env['BULLPEN_MEMORY_SHARED'], '/data/memory/shared');
  for (const value of Object.values(env)) {
    assert.ok(!value.includes('/memory/leon'), `Leon's area must not reach a coordinator: ${value}`);
  }
});

test('buildTicketEnv carries only the ticket title and acceptance', () => {
  assert.deepEqual(buildTicketEnv({ title: 'Fix the brief', acceptance: 'Brief lists deploys' }), {
    BULLPEN_TICKET_TITLE: 'Fix the brief',
    BULLPEN_TICKET_ACCEPTANCE: 'Brief lists deploys',
  });
});

test('buildTicketEnv strips control characters except newline and caps both values', () => {
  const env = buildTicketEnv({ title: `a\u0000b\tc\u001bd\ne${'x'.repeat(200)}`, acceptance: `line 1\nline 2\u007f${'y'.repeat(5000)}` });
  assert.equal(env['BULLPEN_TICKET_TITLE']?.slice(0, 6), 'abcd\ne');
  assert.equal(env['BULLPEN_TICKET_TITLE']?.length, MAX_TICKET_TITLE_ENV_CHARS);
  assert.ok(env['BULLPEN_TICKET_ACCEPTANCE']?.startsWith('line 1\nline 2y'));
  assert.equal(env['BULLPEN_TICKET_ACCEPTANCE']?.length, MAX_TICKET_ACCEPTANCE_ENV_CHARS);
});

test('buildRunEnv adds BULLPEN_REVIEWER_AUTH_FILE only when a reviewer-auth file is given', () => {
  assert.equal('BULLPEN_REVIEWER_AUTH_FILE' in buildRunEnv(BASE), false);
  const env = buildRunEnv({ ...BASE, reviewerAuthFile: '/data/run/r1/reviewer-auth' });
  assert.equal(env['BULLPEN_REVIEWER_AUTH_FILE'], '/data/run/r1/reviewer-auth');
  assert.equal(Object.keys(env).length, Object.keys(buildRunEnv(BASE)).length + 1);
});

test('BENCH-85: the Workbench token never reaches buildRunEnv output, even when it sits in the parent env', () => {
  const tokenValue = 'workbench-bearer-value-xyz';
  const processEnv = { ...BASE.processEnv, WORKBENCH_TOKEN: tokenValue, BULLPEN_WORKBENCH_TOKEN: tokenValue, AUTHORIZATION: `Bearer ${tokenValue}` };
  for (const reviewerAuthFile of [undefined, '/data/run/r1/reviewer-auth']) {
    const env = buildRunEnv({ ...BASE, processEnv, ...(reviewerAuthFile === undefined ? {} : { reviewerAuthFile }) });
    assert.ok(!JSON.stringify(env).includes(tokenValue), 'Workbench token in the run env');
  }
});
