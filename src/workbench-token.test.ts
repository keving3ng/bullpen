import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SecretError, createSecretReader } from './secrets.js';
import type { SecretName } from './secrets.js';
import { Redactor } from './store/redact.js';
import { loadWorkbenchToken, readReleaseToken } from './workbench-token.js';
import type { WorkbenchTokenWarning } from './workbench-token.js';

const VALUE = 'workbench-token-value-abc123';

test('with the secret present: the value, read from workbench-token, and no warning', async () => {
  const warnings: WorkbenchTokenWarning[] = [];
  const asked: SecretName[] = [];
  const token = await loadWorkbenchToken(async (name) => {
    asked.push(name);
    return VALUE;
  }, (warning) => warnings.push(warning));
  assert.equal(token, VALUE);
  assert.deepEqual(asked, ['workbench-token']);
  assert.deepEqual(warnings, []);
});

test('with the secret absent: undefined, exactly one warning, no throw', async () => {
  const warnings: WorkbenchTokenWarning[] = [];
  const token = await loadWorkbenchToken(async (name) => {
    throw new SecretError('vault_secret_missing', name);
  }, (warning) => warnings.push(warning));
  assert.equal(token, undefined);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.code, 'vault_secret_missing');
  assert.match(warnings[0]?.message ?? '', /kv\/projects\/bullpen\/workbench-token/);
});

test('an unreadable or empty secret is not fatal either: undefined and one warning naming the code', async () => {
  for (const [getSecret, code] of [
    [async (name: SecretName) => { throw new SecretError('vault_unavailable', name); }, 'vault_unavailable'],
    [async () => { throw new Error('boom'); }, 'vault_unavailable'],
    [async () => '', 'vault_secret_empty'],
  ] as const) {
    const warnings: WorkbenchTokenWarning[] = [];
    assert.equal(await loadWorkbenchToken(getSecret, (warning) => warnings.push(warning)), undefined);
    assert.deepEqual(warnings.map((warning) => warning.code), [code]);
  }
});

test('read through the secret reader, the value is registered with the redactor', async () => {
  const redactor = new Redactor();
  const fakeFetch = (async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/v1/auth/approle/login')) return new Response(JSON.stringify({ auth: { client_token: 'vault-client-token' } }), { status: 200 });
    if (url.endsWith('/v1/kv/data/projects/bullpen/workbench-token')) return new Response(JSON.stringify({ data: { data: { value: VALUE } } }), { status: 200 });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  const secrets = createSecretReader({ baoAddr: 'http://bao.test', roleId: 'role', readSecretId: async () => 'sid', fetch: fakeFetch, redactor });
  const token = await loadWorkbenchToken((name) => secrets.getSecret(name), () => assert.fail('no warning expected'));
  assert.equal(token, VALUE);
  assert.ok(!redactor.redact(`x ${VALUE} y`).includes(VALUE));
});

const SHARED = 'shared-token-value';
const refusal = (code: 'vault_secret_missing' | 'vault_auth_failed') => async (): Promise<string> => {
  throw new SecretError(code, 'bullpen-release-workbench-token');
};

test('BULLPEN-506: the release job records with its own token when the vault has one', async () => {
  const asked: SecretName[] = [];
  const token = await readReleaseToken(async (name) => {
    asked.push(name);
    return VALUE;
  }, SHARED, () => assert.fail('no warning expected'));
  assert.equal(token, VALUE);
  assert.deepEqual(asked, ['bullpen-release-workbench-token']);
});

test('BULLPEN-506: without its own token the release job keeps the shared one, warning only for a real vault fault', async () => {
  const warnings: WorkbenchTokenWarning[] = [];
  const warn = (warning: WorkbenchTokenWarning): void => {
    warnings.push(warning);
  };
  assert.equal(await readReleaseToken(refusal('vault_secret_missing'), SHARED, warn), SHARED);
  assert.equal(warnings.length, 0);
  assert.equal(await readReleaseToken(refusal('vault_auth_failed'), SHARED, warn), SHARED);
  assert.deepEqual(warnings.map((warning) => warning.code), ['vault_auth_failed']);
});
