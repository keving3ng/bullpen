import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KEG_SERVICE_TOKEN_VAULT_PATH, createKegTokenResolver, missingKegServices } from './keg-token-presence.js';
import { SecretError } from './secrets.js';
import type { SecretName } from './secrets.js';

const SERVICE_VALUE = 'per-service-secret-value';
const FLEET_VALUE = 'fleet-secret-value';

/** A vault holding exactly `secrets`; every other name is vault_secret_missing. */
function vault(secrets: Record<string, string>, asked: string[] = []): (name: SecretName) => Promise<string> {
  return async (name) => {
    asked.push(name);
    const value = secrets[name];
    if (value === undefined) throw new SecretError('vault_secret_missing', name);
    return value;
  };
}

test('per-service token wins and the fleet token is not read', async () => {
  const asked: string[] = [];
  const { resolveKegToken, hasServiceKegToken: hasKegToken } = createKegTokenResolver(vault({ 'keg-token-overpour': SERVICE_VALUE, 'keg-token-fleet': FLEET_VALUE }, asked));
  assert.equal(await resolveKegToken('overpour'), SERVICE_VALUE);
  assert.deepEqual(asked, ['keg-token-overpour']);
  const present = await hasKegToken('overpour');
  assert.equal(present, true);
  assert.ok(!JSON.stringify(present).includes(SERVICE_VALUE));
});

test('fleet token is the fallback when the per-service token is missing', async () => {
  const { resolveKegToken } = createKegTokenResolver(vault({ 'keg-token-fleet': FLEET_VALUE }));
  assert.equal(await resolveKegToken('vivisualizer'), FLEET_VALUE);
});

test('both missing resolves to undefined and the service check is false', async () => {
  const { resolveKegToken, hasServiceKegToken: hasKegToken } = createKegTokenResolver(vault({}));
  assert.equal(await resolveKegToken('vivisualizer'), undefined);
  assert.equal(await hasKegToken('vivisualizer'), false);
});

test('any other error is rethrown, from either secret', async () => {
  for (const code of ['vault_unavailable', 'vault_auth_failed', 'vault_cas_conflict'] as const) {
    const failing = createKegTokenResolver(async (name) => { throw new SecretError(code, name); });
    await assert.rejects(failing.resolveKegToken('overpour'), (error: unknown) => error instanceof SecretError && error.code === code);
    await assert.rejects(failing.hasServiceKegToken('overpour'), (error: unknown) => error instanceof SecretError && error.code === code);
  }
  const fleetDown = createKegTokenResolver(async (name) => {
    if (name === 'keg-token-fleet') throw new SecretError('vault_unavailable', name);
    throw new SecretError('vault_secret_missing', name);
  });
  await assert.rejects(fleetDown.resolveKegToken('overpour'), (error: unknown) => error instanceof SecretError && error.code === 'vault_unavailable');
  const plain = createKegTokenResolver(async () => { throw new Error('network down'); });
  await assert.rejects(plain.hasServiceKegToken('overpour'), /network down/);
});

test('no negative caching: a token created later counts on the next check', async () => {
  const secrets: Record<string, string> = {};
  const { hasServiceKegToken: hasKegToken } = createKegTokenResolver(vault(secrets));
  assert.equal(await hasKegToken('overpour'), false);
  secrets['keg-token-overpour'] = SERVICE_VALUE;
  assert.equal(await hasKegToken('overpour'), true);
});

test('missingKegServices dedupes, keeps order, and lets a check failure reject', async () => {
  const present = new Set(['b']);
  const has = async (service: string): Promise<boolean> => present.has(service);
  assert.deepEqual(await missingKegServices(['c', 'b', 'a', 'c'], has), ['c', 'a']);
  await assert.rejects(missingKegServices(['a'], async () => { throw new Error('vault down'); }), /vault down/);
});

test('the coordinator-path functions never read or return the fleet token', async () => {
  const asked: string[] = [];
  const { readServiceKegToken, hasServiceKegToken } = createKegTokenResolver(vault({ 'keg-token-fleet': FLEET_VALUE }, asked));
  assert.equal(await readServiceKegToken('vivisualizer'), undefined);
  assert.equal(await hasServiceKegToken('vivisualizer'), false);
  assert.deepEqual(asked, ['keg-token-vivisualizer', 'keg-token-vivisualizer']);
});

test('service vault path', () => {
  assert.equal(KEG_SERVICE_TOKEN_VAULT_PATH, 'kv/projects/bullpen/keg-token-<service>');
});
