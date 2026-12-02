import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KEG_MINTER_TOKEN_VAULT_PATH, KEG_SERVICE_TOKEN_VAULT_PATH, KEG_CATALOG_CACHE_MS, createKegTokenResolver, missingKegServices } from './keg-token-presence.js';
import type { KegServiceCatalog } from './clients/keg.js';
import { SecretError } from './secrets.js';
import type { SecretName } from './secrets.js';

const SERVICE_VALUE = 'per-service-secret-value';
const MINTER_VALUE = 'minter-secret-value';
const OPTED_IN: KegServiceCatalog = { vivisualizer: { deployers: ['bullpen'] }, overpour: { deployers: [] } };

/** A vault holding exactly `secrets`; every other name is vault_secret_missing. */
function vault(secrets: Record<string, string>, asked: string[] = []): (name: SecretName) => Promise<string> {
  return async (name) => {
    asked.push(name);
    const value = secrets[name];
    if (value === undefined) throw new SecretError('vault_secret_missing', name);
    return value;
  };
}

interface CatalogFake {
  catalog: (minterToken: string) => Promise<KegServiceCatalog>;
  tokens: string[];
}

function catalogFake(result: KegServiceCatalog | Error): CatalogFake {
  const tokens: string[] = [];
  return {
    tokens,
    catalog: async (minterToken) => {
      tokens.push(minterToken);
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

test('per-service token: read, present, and the minter is never consulted', async () => {
  const asked: string[] = [];
  const fake = catalogFake(OPTED_IN);
  const resolver = createKegTokenResolver(vault({ 'keg-token-overpour': SERVICE_VALUE, 'keg-minter-token': MINTER_VALUE }, asked), { catalog: fake.catalog });
  assert.equal(await resolver.readServiceKegToken('overpour'), SERVICE_VALUE);
  const present = await resolver.hasServiceKegToken('overpour');
  assert.equal(present, true);
  assert.ok(!JSON.stringify(present).includes(SERVICE_VALUE));
  assert.equal(await resolver.hasDispatchKegToken('overpour'), true);
  assert.deepEqual(asked, ['keg-token-overpour', 'keg-token-overpour', 'keg-token-overpour']);
  assert.equal(fake.tokens.length, 0);
});

test('dispatch presence: the minter token plus an opted-in service counts; the service token check does not', async () => {
  const fake = catalogFake(OPTED_IN);
  const resolver = createKegTokenResolver(vault({ 'keg-minter-token': MINTER_VALUE }), { catalog: fake.catalog });
  assert.equal(await resolver.hasDispatchKegToken('vivisualizer'), true);
  assert.equal(await resolver.hasServiceKegToken('vivisualizer'), false);
  assert.deepEqual(fake.tokens, [MINTER_VALUE]);
});

test('dispatch presence: not opted in, unregistered or protected services are absent', async () => {
  const catalog: KegServiceCatalog = { ...OPTED_IN, workbench: { deployers: ['bullpen'] } };
  const resolver = createKegTokenResolver(vault({ 'keg-minter-token': MINTER_VALUE }), { catalog: catalogFake(catalog).catalog });
  assert.equal(await resolver.hasDispatchKegToken('overpour'), false);
  assert.equal(await resolver.hasDispatchKegToken('unknown-svc'), false);
  assert.equal(await resolver.hasDispatchKegToken('workbench'), false);
});

test('dispatch presence: no minter token, or no catalog source, is absent without calling Keg', async () => {
  const fake = catalogFake(OPTED_IN);
  assert.equal(await createKegTokenResolver(vault({}), { catalog: fake.catalog }).hasDispatchKegToken('vivisualizer'), false);
  assert.equal(fake.tokens.length, 0);
  assert.equal(await createKegTokenResolver(vault({ 'keg-minter-token': MINTER_VALUE })).hasDispatchKegToken('vivisualizer'), false);
});

test('the catalog is cached for at most 60 s, across services', async () => {
  let nowMs = 1_000_000;
  const fake = catalogFake(OPTED_IN);
  const resolver = createKegTokenResolver(vault({ 'keg-minter-token': MINTER_VALUE }), { catalog: fake.catalog, now: () => nowMs });
  assert.equal(KEG_CATALOG_CACHE_MS, 60_000);
  await resolver.hasDispatchKegToken('vivisualizer');
  await resolver.hasDispatchKegToken('overpour');
  nowMs += KEG_CATALOG_CACHE_MS - 1;
  await resolver.hasDispatchKegToken('vivisualizer');
  assert.equal(fake.tokens.length, 1);
  nowMs += 1;
  await resolver.hasDispatchKegToken('vivisualizer');
  assert.equal(fake.tokens.length, 2);
});

test('a catalog failure rejects, is never cached, and never counts as present', async () => {
  let fail = true;
  const tokens: string[] = [];
  const resolver = createKegTokenResolver(vault({ 'keg-minter-token': MINTER_VALUE }), {
    catalog: async (token) => {
      tokens.push(token);
      if (fail) throw new Error('keg unreachable');
      return OPTED_IN;
    },
  });
  await assert.rejects(resolver.hasDispatchKegToken('vivisualizer'), /keg unreachable/);
  fail = false;
  assert.equal(await resolver.hasDispatchKegToken('vivisualizer'), true);
  assert.equal(tokens.length, 2);
});

test('readMinterToken: the value, undefined when missing, other errors reject', async () => {
  assert.equal(await createKegTokenResolver(vault({ 'keg-minter-token': MINTER_VALUE })).readMinterToken(), MINTER_VALUE);
  assert.equal(await createKegTokenResolver(vault({})).readMinterToken(), undefined);
  const down = createKegTokenResolver(async (name) => { throw new SecretError('vault_unavailable', name); });
  await assert.rejects(down.readMinterToken(), (error: unknown) => error instanceof SecretError && error.code === 'vault_unavailable');
});

test('any error other than missing is rethrown, from either secret', async () => {
  for (const code of ['vault_unavailable', 'vault_auth_failed', 'vault_cas_conflict'] as const) {
    const failing = createKegTokenResolver(async (name) => { throw new SecretError(code, name); });
    await assert.rejects(failing.readServiceKegToken('overpour'), (error: unknown) => error instanceof SecretError && error.code === code);
    await assert.rejects(failing.hasServiceKegToken('overpour'), (error: unknown) => error instanceof SecretError && error.code === code);
    await assert.rejects(failing.hasDispatchKegToken('overpour'), (error: unknown) => error instanceof SecretError && error.code === code);
  }
  const minterDown = createKegTokenResolver(async (name) => {
    if (name === 'keg-minter-token') throw new SecretError('vault_unavailable', name);
    throw new SecretError('vault_secret_missing', name);
  }, { catalog: catalogFake(OPTED_IN).catalog });
  await assert.rejects(minterDown.hasDispatchKegToken('vivisualizer'), (error: unknown) => error instanceof SecretError && error.code === 'vault_unavailable');
  const plain = createKegTokenResolver(async () => { throw new Error('network down'); });
  await assert.rejects(plain.hasServiceKegToken('overpour'), /network down/);
});

test('no negative caching of secrets: a token created later counts on the next check', async () => {
  const secrets: Record<string, string> = {};
  const resolver = createKegTokenResolver(vault(secrets), { catalog: catalogFake(OPTED_IN).catalog });
  assert.equal(await resolver.hasServiceKegToken('overpour'), false);
  assert.equal(await resolver.hasDispatchKegToken('vivisualizer'), false);
  secrets['keg-token-overpour'] = SERVICE_VALUE;
  secrets['keg-minter-token'] = MINTER_VALUE;
  assert.equal(await resolver.hasServiceKegToken('overpour'), true);
  assert.equal(await resolver.hasDispatchKegToken('vivisualizer'), true);
});

test('missingKegServices dedupes, keeps order, and lets a check failure reject', async () => {
  const present = new Set(['b']);
  const has = async (service: string): Promise<boolean> => present.has(service);
  assert.deepEqual(await missingKegServices(['c', 'b', 'a', 'c'], has), ['c', 'a']);
  await assert.rejects(missingKegServices(['a'], async () => { throw new Error('vault down'); }), /vault down/);
});

test('vault paths', () => {
  assert.equal(KEG_SERVICE_TOKEN_VAULT_PATH, 'kv/projects/bullpen/keg-token-<service>');
  assert.equal(KEG_MINTER_TOKEN_VAULT_PATH, 'kv/projects/bullpen/keg-minter-token');
});
