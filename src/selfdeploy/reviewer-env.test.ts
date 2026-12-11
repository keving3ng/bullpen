import { test } from 'node:test';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { buildReviewerEnv, MAX_REVIEWER_AUTH_FILE_BYTES, registerReviewerCredentials, REVIEWER_AUTH_FILE_ENV, reviewerAuthFileContent } from './reviewer-env.js';
import type { ReviewerAuthFileReader } from './reviewer-env.js';
import { Redactor } from '../store/redact.js';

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

const AUTH_PATH = '/data/run/r1/reviewer-auth';
const FILE_ENV = { PATH: '/usr/bin', [REVIEWER_AUTH_FILE_ENV]: AUTH_PATH };

/** A reader that serves `text` for AUTH_PATH only, recording what it was asked for. */
function readerOf(text: string, asked: string[] = []): ReviewerAuthFileReader {
  return (path, maxBytes) => {
    asked.push(`${path}:${maxBytes}`);
    if (path !== AUTH_PATH) throw new Error('ENOENT');
    return text;
  };
}

test('with no credential in the env, the reviewer reads the one in BULLPEN_REVIEWER_AUTH_FILE', () => {
  const asked: string[] = [];
  const oauth = buildReviewerEnv(FILE_ENV, '/tmp/rev', readerOf('CLAUDE_CODE_OAUTH_TOKEN=file-oauth-value\n', asked));
  assert.deepEqual(oauth, { HOME: '/tmp/rev', CLAUDE_CONFIG_DIR: '/tmp/rev/.claude', PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN: 'file-oauth-value' });
  assert.deepEqual(asked, [`${AUTH_PATH}:${MAX_REVIEWER_AUTH_FILE_BYTES + 1}`]);
  const apiKey = buildReviewerEnv(FILE_ENV, '/tmp/rev', readerOf('ANTHROPIC_API_KEY=file-key-value'));
  assert.equal(apiKey['ANTHROPIC_API_KEY'], 'file-key-value');
  assert.equal('CLAUDE_CODE_OAUTH_TOKEN' in apiKey, false);
  // BULLPEN-159: an OpenRouter run's reviewer gets OpenRouter's endpoint and an empty ANTHROPIC_API_KEY, never an OAuth token.
  const openrouter = buildReviewerEnv(FILE_ENV, '/tmp/rev', readerOf('ANTHROPIC_AUTH_TOKEN=file-or-value\n'));
  assert.deepEqual(openrouter, {
    HOME: '/tmp/rev', CLAUDE_CONFIG_DIR: '/tmp/rev/.claude', PATH: '/usr/bin', ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: 'file-or-value',
  });
});

test('a credential in the process env wins and the file is not read', () => {
  const asked: string[] = [];
  const env = buildReviewerEnv({ ...FILE_ENV, ANTHROPIC_API_KEY: 'env-key-value' }, '/tmp/rev', readerOf('CLAUDE_CODE_OAUTH_TOKEN=file-value\n', asked));
  assert.equal(env['ANTHROPIC_API_KEY'], 'env-key-value');
  assert.equal('CLAUDE_CODE_OAUTH_TOKEN' in env, false);
  assert.deepEqual(asked, []);
});

test('an empty credential in the env does not count: the file is used', () => {
  const env = buildReviewerEnv({ ...FILE_ENV, CLAUDE_CODE_OAUTH_TOKEN: '' }, '/tmp/rev', readerOf('CLAUDE_CODE_OAUTH_TOKEN=file-value\n'));
  assert.equal(env['CLAUDE_CODE_OAUTH_TOKEN'], 'file-value');
});

test('a malformed reviewer-auth file is refused without echoing its content', () => {
  const secret = 'super-secret-value';
  const malformed = [
    '', '\n', `${secret}\n`, `CLAUDE_CODE_OAUTH_TOKEN=${secret}\nANTHROPIC_API_KEY=${secret}\n`, `CLAUDE_CODE_OAUTH_TOKEN=${secret}\n\n`,
    'CLAUDE_CODE_OAUTH_TOKEN=\n', 'ANTHROPIC_API_KEY=', `GITHUB_TOKEN=${secret}\n`, `PATH=${secret}\n`, ` CLAUDE_CODE_OAUTH_TOKEN=${secret}\n`,
  ];
  for (const text of malformed) {
    assert.throws(() => buildReviewerEnv(FILE_ENV, '/tmp/rev', readerOf(text)), (error: unknown) => {
      return error instanceof Error && error.message.includes(REVIEWER_AUTH_FILE_ENV) && !error.message.includes(secret);
    }, JSON.stringify(text));
  }
});

test('a reviewer-auth file over 4 KB is refused', () => {
  const big = `CLAUDE_CODE_OAUTH_TOKEN=${'x'.repeat(MAX_REVIEWER_AUTH_FILE_BYTES)}\n`;
  assert.throws(() => buildReviewerEnv(FILE_ENV, '/tmp/rev', readerOf(big)), /larger than 4096 bytes/);
  const fits = `CLAUDE_CODE_OAUTH_TOKEN=${'x'.repeat(MAX_REVIEWER_AUTH_FILE_BYTES - 25)}\n`;
  assert.equal(Buffer.byteLength(fits), MAX_REVIEWER_AUTH_FILE_BYTES);
  assert.doesNotThrow(() => buildReviewerEnv(FILE_ENV, '/tmp/rev', readerOf(fits)));
});

test('a missing or unreadable reviewer-auth file says so', () => {
  assert.throws(() => buildReviewerEnv({ ...FILE_ENV, [REVIEWER_AUTH_FILE_ENV]: '/nope' }, '/tmp/rev', readerOf('')), /BULLPEN_REVIEWER_AUTH_FILE file could not be read \(ENOENT\)/);
});

test('with neither source the error names both: the env credentials and the unset file variable', () => {
  assert.throws(
    () => buildReviewerEnv({ PATH: '/usr/bin' }, '/tmp/rev', readerOf('')),
    /none of CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN is in the environment, and BULLPEN_REVIEWER_AUTH_FILE is not set/,
  );
});

test('the real reader refuses a symlink and reads a real file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-reviewer-auth-'));
  try {
    const real = join(dir, 'reviewer-auth');
    writeFileSync(real, reviewerAuthFileContent({ key: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'real-file-value' }), { mode: 0o600 });
    const link = join(dir, 'link');
    symlinkSync(real, link);
    assert.equal(buildReviewerEnv({ [REVIEWER_AUTH_FILE_ENV]: real }, dir)['CLAUDE_CODE_OAUTH_TOKEN'], 'real-file-value');
    assert.throws(() => buildReviewerEnv({ [REVIEWER_AUTH_FILE_ENV]: link }, dir), /could not be read/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a credential read from the file is registered with the redactor and then never printed', () => {
  const env = buildReviewerEnv(FILE_ENV, '/tmp/rev', readerOf('CLAUDE_CODE_OAUTH_TOKEN=file-oauth-secret-value\n'));
  const redactor = new Redactor();
  registerReviewerCredentials(env, (value) => redactor.register(value));
  const line = redactor.redact('claude said: file-oauth-secret-value');
  assert.equal(line, 'claude said: [redacted]');
});

test('BENCH-85: the Workbench token reaches neither the reviewer env nor the reviewer-auth file content', () => {
  const tokenValue = 'workbench-bearer-value-xyz';
  const processEnv = { PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-value', WORKBENCH_TOKEN: tokenValue, AUTHORIZATION: `Bearer ${tokenValue}` };
  assert.ok(!JSON.stringify(buildReviewerEnv(processEnv, '/tmp/rev')).includes(tokenValue));
  const fromFile = buildReviewerEnv({ PATH: '/usr/bin', WORKBENCH_TOKEN: tokenValue, [REVIEWER_AUTH_FILE_ENV]: AUTH_PATH }, '/tmp/rev', readerOf('CLAUDE_CODE_OAUTH_TOKEN=file-oauth-value\n'));
  assert.ok(!JSON.stringify(fromFile).includes(tokenValue));
  assert.ok(!reviewerAuthFileContent({ key: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'oauth-value' }).includes(tokenValue));
});
