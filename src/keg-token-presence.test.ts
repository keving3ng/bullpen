import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHasKegToken, kegTokenVaultPath, missingKegServices } from './keg-token-presence.js';
import { SecretError } from './secrets.js';
import type { SecretName } from './secrets.js';

const SECRET_VALUE = 'keg-secret-value-must-never-leak';

test('present token is true and the value is not returned', async () => {
  const asked: string[] = [];
  const hasKegToken = createHasKegToken(async (name: SecretName) => {
    asked.push(name);
    return SECRET_VALUE;
  });
  const result = await hasKegToken('overpour');
  assert.equal(result, true);
  assert.deepEqual(asked, ['keg-token-overpour']);
  assert.ok(!JSON.stringify(result).includes(SECRET_VALUE));
});

test('vault_secret_missing is false', async () => {
  const hasKegToken = createHasKegToken(async (name) => {
    throw new SecretError('vault_secret_missing', name);
  });
  assert.equal(await hasKegToken('vivisualizer'), false);
});

test('any other error is rethrown, not read as missing or present', async () => {
  for (const code of ['vault_unavailable', 'vault_auth_failed', 'vault_cas_conflict'] as const) {
    const hasKegToken = createHasKegToken(async (name) => {
      throw new SecretError(code, name);
    });
    await assert.rejects(hasKegToken('overpour'), (error: unknown) => error instanceof SecretError && error.code === code);
  }
  const plain = createHasKegToken(async () => {
    throw new Error('network down');
  });
  await assert.rejects(plain('overpour'), /network down/);
});

test('no negative caching: a token created later counts on the next check', async () => {
  let created = false;
  const hasKegToken = createHasKegToken(async (name) => {
    if (!created) throw new SecretError('vault_secret_missing', name);
    return SECRET_VALUE;
  });
  assert.equal(await hasKegToken('overpour'), false);
  created = true;
  assert.equal(await hasKegToken('overpour'), true);
});

test('missingKegServices dedupes, keeps order, and lets a check failure reject', async () => {
  const present = new Set(['b']);
  const has = async (service: string): Promise<boolean> => present.has(service);
  assert.deepEqual(await missingKegServices(['c', 'b', 'a', 'c'], has), ['c', 'a']);
  await assert.rejects(missingKegServices(['a'], async () => { throw new Error('vault down'); }), /vault down/);
});

test('kegTokenVaultPath', () => {
  assert.equal(kegTokenVaultPath('vivisualizer'), 'kv/projects/bullpen/keg-token-vivisualizer');
});
