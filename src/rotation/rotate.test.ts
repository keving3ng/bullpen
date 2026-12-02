import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Notice, NotifyResult } from '../messaging/notifier.js';
import { createSecretReader } from '../secrets.js';
import type { SecretName } from '../secrets.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { SECRET_POLICIES } from './policy.js';
import type { SecretPolicy } from './policy.js';
import { createKegTokenVerifier, createRotationRunner, createSecretsDue, rotateSecret } from './rotate.js';
import type { KegCredentialOps, RotationDeps } from './rotate.js';

const TZ = 'America/Toronto';
const BAO_ADDR = 'http://bao.test:8200';
const DAY_MS = 24 * 60 * 60 * 1000;
/** 03:30 on 2026-12-02 in Toronto (UTC-5). */
const NOW = new Date('2026-12-02T08:30:00Z');
const OLD_CANARY = 'canary-old-value-0001';
const OLD_KEG_TOKEN = 'keg-old-token-value-0001';
const NEW_KEG_TOKEN = 'keg-new-token-value-0002';
const KEG_SERVICE = 'overpour';
const HEX_64 = /^[0-9a-f]{64}$/;

function policyFor(name: SecretName): SecretPolicy {
  const policy = SECRET_POLICIES.find((candidate) => candidate.name === name);
  if (policy === undefined) throw new Error(`no policy for ${name}`);
  return policy;
}

function daysAgo(days: number, from: Date = NOW): string {
  return new Date(from.getTime() - days * DAY_MS).toISOString();
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

interface StoredSecret {
  versions: string[];
  updatedTime: string;
}

interface VaultRequest {
  method: string;
  path: string;
  body: string | null;
}

/** A stateful KV v2 fake: versions per secret, real check-and-set, optional forced failures. */
class FakeVault {
  readonly secrets = new Map<string, StoredSecret>();
  readonly requests: VaultRequest[] = [];
  metadataStatus = 200;
  /** Runs before a write is applied; lets a test simulate a concurrent writer. */
  beforeWrite: (name: string) => void = () => undefined;

  constructor(private readonly clock: { now: Date }) {}

  seed(name: string, value: string, version: number, updatedTime: string): void {
    const versions = Array.from({ length: version - 1 }, (_, index) => `older-${index}`);
    this.secrets.set(name, { versions: [...versions, value], updatedTime });
  }

  current(name: string): { value: string; version: number } {
    const stored = this.secrets.get(name);
    if (stored === undefined) throw new Error(`no secret ${name}`);
    return { value: stored.versions[stored.versions.length - 1] ?? '', version: stored.versions.length };
  }

  writes(): VaultRequest[] {
    return this.requests.filter((request) => request.method === 'POST' && request.path.startsWith('/v1/kv/data/'));
  }

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = String(input).slice(BAO_ADDR.length);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : null;
    this.requests.push({ method, path, body });
    if (path === '/v1/auth/approle/login') return json(200, { auth: { client_token: 'client-token-xyz' } });
    if (path.startsWith('/v1/kv/metadata/projects/bullpen/')) return this.metadata(path.slice('/v1/kv/metadata/projects/bullpen/'.length));
    const name = path.slice('/v1/kv/data/projects/bullpen/'.length);
    if (method === 'POST') return this.write(name, body);
    return this.read(name);
  }) as typeof fetch;

  private metadata(name: string): Response {
    if (this.metadataStatus !== 200) return json(this.metadataStatus, { errors: ['permission denied'] });
    const stored = this.secrets.get(name);
    if (stored === undefined) return json(404, { errors: [] });
    return json(200, { data: { current_version: stored.versions.length, updated_time: stored.updatedTime } });
  }

  private read(name: string): Response {
    const stored = this.secrets.get(name);
    if (stored === undefined) return json(404, { errors: [] });
    return json(200, { data: { data: { value: stored.versions[stored.versions.length - 1] } } });
  }

  private write(name: string, body: string | null): Response {
    this.beforeWrite(name);
    const parsed: unknown = JSON.parse(body ?? 'null');
    const request = parsed as { options: { cas: number }; data: { value: string } };
    const stored = this.secrets.get(name) ?? { versions: [], updatedTime: '' };
    if (request.options.cas !== stored.versions.length) {
      return json(400, { errors: ['check-and-set parameter did not match the current version'] });
    }
    stored.versions.push(request.data.value);
    stored.updatedTime = this.clock.now.toISOString();
    this.secrets.set(name, stored);
    return json(200, { data: { version: stored.versions.length } });
  }
}

interface FakeKeg extends KegCredentialOps {
  minted: string[];
  revoked: string[];
  verified: Array<{ service: string; token: string }>;
}

function fakeKeg(options: { verifyFails?: boolean; tokens?: string[]; ids?: string[] } = {}): FakeKeg {
  const tokens = [...(options.tokens ?? [NEW_KEG_TOKEN])];
  const ids = [...(options.ids ?? [])];
  const keg: FakeKeg = {
    minted: [],
    revoked: [],
    verified: [],
    async mint(service) {
      const token = tokens.shift() ?? 'keg-spare-token-value-9999';
      const id = ids.shift() ?? `cred-${keg.minted.length + 1}`;
      keg.minted.push(`${service}:${id}`);
      return { id, token };
    },
    async revoke(id) {
      keg.revoked.push(id);
    },
    async verify(service, token) {
      keg.verified.push({ service, token });
      if (options.verifyFails === true) throw new Error('keg HTTP 401');
    },
  };
  return keg;
}

function setup(options: { writes?: boolean; keg?: KegCredentialOps } = {}) {
  const clock = { now: NOW };
  const vault = new FakeVault(clock);
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const notices: Notice[] = [];
  const secrets = createSecretReader({ baoAddr: BAO_ADDR, roleId: 'role-1', readSecretId: async () => 'secret-id-abc', fetch: vault.fetch, redactor, now: () => clock.now.getTime() });
  const deps: RotationDeps = {
    db,
    redactor,
    tz: TZ,
    now: () => clock.now,
    secrets,
    notifier: {
      async notify(notice): Promise<NotifyResult> {
        notices.push(notice);
        return 'sent';
      },
    },
    writes: options.writes ?? true,
    ...(options.keg !== undefined ? { keg: options.keg } : {}),
  };
  return { clock, vault, db, redactor, notices, deps };
}

function rotationStages(db: ReturnType<typeof openDatabase>, secret: string): string[] {
  const rows = db.prepare("SELECT payload FROM events WHERE kind = 'rotation' ORDER BY id").all();
  return rows
    .map((row) => JSON.parse(String(row['payload'])) as { secret?: string; stage: string })
    .filter((payload) => payload.secret === secret)
    .map((payload) => payload.stage);
}

function rawEventRows(db: ReturnType<typeof openDatabase>): string[] {
  return db.prepare('SELECT actor, kind, project, ticket, payload FROM events').all().map((row) => JSON.stringify(row));
}

test('canary rotated end to end with fake vault', async () => {
  const t = setup();
  t.vault.seed('rotation-canary', OLD_CANARY, 3, daysAgo(8));

  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'rotated');

  const current = t.vault.current('rotation-canary');
  assert.equal(current.version, 4);
  assert.notEqual(current.value, OLD_CANARY);
  assert.match(current.value, HEX_64);
  const [write] = t.vault.writes();
  assert.ok(write !== undefined);
  assert.deepEqual((JSON.parse(write.body ?? '{}') as { options: unknown }).options, { cas: 3 });
  assert.deepEqual(rotationStages(t.db, 'rotation-canary'), ['minted', 'stored', 'verified', 'rotated']);
  assert.equal(t.redactor.redact(current.value), '[redacted]');
  assert.deepEqual(t.notices, []);
});

test('canary younger than actAtDays → not_due, no write', async () => {
  const t = setup();
  t.vault.seed('rotation-canary', OLD_CANARY, 3, daysAgo(6));
  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'not_due');
  assert.deepEqual(t.vault.writes(), []);
});

test('verify failure restores previous version + exception', async () => {
  const keg = fakeKeg({ verifyFails: true });
  const t = setup({ keg });
  t.vault.seed('keg-token-overpour', OLD_KEG_TOKEN, 5, daysAgo(80));

  assert.equal(await rotateSecret(t.deps, policyFor('keg-token-overpour')), 'failed');

  const current = t.vault.current('keg-token-overpour');
  assert.equal(current.version, 7, 'new value written as v6, previous value restored as v7');
  assert.equal(current.value, OLD_KEG_TOKEN);
  assert.deepEqual(keg.verified, [{ service: KEG_SERVICE, token: NEW_KEG_TOKEN }]);
  assert.deepEqual(keg.revoked, []);
  assert.deepEqual(rotationStages(t.db, 'keg-token-overpour'), ['minted', 'stored', 'verify_failed', 'restored']);
  assert.equal(t.notices.length, 1);
  assert.equal(t.notices[0]?.kind, 'exception');
  assert.equal(t.notices[0]?.ref, 'rotation:keg-token-overpour');
});

test('keg rotation revokes the previous credential once its id is known', async () => {
  const keg = fakeKeg({ tokens: [NEW_KEG_TOKEN, 'keg-third-token-value-0003'] });
  const t = setup({ keg });
  t.vault.seed('keg-token-overpour', OLD_KEG_TOKEN, 1, daysAgo(80));

  assert.equal(await rotateSecret(t.deps, policyFor('keg-token-overpour')), 'rotated');
  assert.deepEqual(keg.revoked, [], 'the first credential was not minted by Bullpen, so its id is unknown');
  assert.deepEqual(rotationStages(t.db, 'keg-token-overpour'), ['minted', 'stored', 'verified', 'revoke_skipped', 'rotated']);

  t.clock.now = new Date(NOW.getTime() + 80 * DAY_MS);
  assert.equal(await rotateSecret(t.deps, policyFor('keg-token-overpour')), 'rotated');
  assert.deepEqual(keg.revoked, ['cred-1']);
  assert.equal(t.vault.current('keg-token-overpour').value, 'keg-third-token-value-0003');
});

test('keg revoke targets the most recently minted credential, not the highest id', async () => {
  const keg = fakeKeg({
    ids: ['zz-first', 'mm-second', 'aa-third'],
    tokens: ['keg-token-value-first-01', 'keg-token-value-second-02', 'keg-token-value-third-03'],
  });
  const t = setup({ keg });
  t.vault.seed('keg-token-overpour', OLD_KEG_TOKEN, 1, daysAgo(80));
  for (const round of [0, 1, 2]) {
    t.clock.now = new Date(NOW.getTime() + round * 80 * DAY_MS);
    assert.equal(await rotateSecret(t.deps, policyFor('keg-token-overpour')), 'rotated');
  }
  assert.deepEqual(keg.revoked, ['zz-first', 'mm-second']);
});

test('keg secret without keg ops → manual_due, no write', async () => {
  const t = setup();
  t.vault.seed('keg-token-overpour', OLD_KEG_TOKEN, 1, daysAgo(80));
  assert.equal(await rotateSecret(t.deps, policyFor('keg-token-overpour')), 'manual_due');
  assert.deepEqual(t.vault.writes(), []);
});

test('manual secret 80 days old → secretsDue, no write', async () => {
  const t = setup();
  t.vault.seed('github-token', 'github-token-value-0001', 2, daysAgo(80));
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(1));
  t.vault.seed('keg-token-overpour', OLD_KEG_TOKEN, 1, daysAgo(10));
  t.vault.seed('claude-oauth-token', 'claude-oauth-value-0001', 1, daysAgo(100));
  t.vault.seed('telegram-bot-token', 'telegram-bot-value-0001', 1, daysAgo(100));
  t.vault.seed('anthropic-overflow-key', 'overflow-key-value-0001', 1, daysAgo(100));

  assert.deepEqual(await createSecretsDue(t.deps)(), ['github-token']);
  assert.equal(await rotateSecret(t.deps, policyFor('github-token')), 'manual_due');
  assert.equal(await createRotationRunner(t.deps)(jobStub(), NOW), 'ok');
  assert.deepEqual(t.vault.writes(), []);
  assert.deepEqual(t.notices, []);
});

test('CAS conflict → failed, nothing revoked', async () => {
  const keg = fakeKeg();
  const t = setup({ keg });
  t.vault.seed('keg-token-overpour', OLD_KEG_TOKEN, 4, daysAgo(80));
  t.vault.beforeWrite = (name) => {
    t.vault.beforeWrite = () => undefined;
    t.vault.secrets.get(name)?.versions.push('concurrent-writer-value-01');
  };

  assert.equal(await rotateSecret(t.deps, policyFor('keg-token-overpour')), 'failed');

  assert.deepEqual(keg.revoked, []);
  assert.deepEqual(keg.verified, []);
  assert.equal(t.vault.current('keg-token-overpour').value, 'concurrent-writer-value-01');
  assert.deepEqual(rotationStages(t.db, 'keg-token-overpour'), ['minted', 'store_failed']);
  assert.equal(t.notices[0]?.kind, 'exception');
});

test('no rotation event contains the value', async () => {
  const keg = fakeKeg({ verifyFails: true });
  const t = setup({ keg });
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(8));
  t.vault.seed('keg-token-overpour', OLD_KEG_TOKEN, 1, daysAgo(80));

  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'rotated');
  assert.equal(await rotateSecret(t.deps, policyFor('keg-token-overpour')), 'failed');

  const newCanary = t.vault.current('rotation-canary').value;
  const values = [OLD_CANARY, newCanary, OLD_KEG_TOKEN, NEW_KEG_TOKEN];
  const rows = rawEventRows(t.db);
  assert.ok(rows.some((row) => row.includes('"rotation"')), 'rotation events were written');
  for (const row of rows) {
    // Checked unredacted: a value that reached a payload would show as [redacted], so that marker fails too.
    assert.ok(!row.includes('[redacted]'), `event row was redacted: ${row}`);
    for (const value of values) assert.ok(!row.includes(value), 'event row holds a secret value');
  }
  for (const notice of t.notices) {
    for (const value of values) assert.ok(!notice.text.includes(value), 'notice holds a secret value');
  }
});

test('writes off: runner reports due secrets, never writes, and ignores the canary', async () => {
  const keg = fakeKeg();
  const t = setup({ writes: false, keg });
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(8));
  t.vault.seed('keg-token-overpour', OLD_KEG_TOKEN, 1, daysAgo(80));

  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'not_due');
  assert.equal(await rotateSecret(t.deps, policyFor('keg-token-overpour')), 'manual_due');
  assert.equal(await createRotationRunner(t.deps)(jobStub(), NOW), 'ok');

  assert.deepEqual(t.vault.writes(), []);
  assert.deepEqual(keg.minted, []);
  assert.deepEqual(await createSecretsDue(t.deps)(), ['keg-token-overpour']);
  const metadataReads = t.vault.requests.filter((request) => request.path.startsWith('/v1/kv/metadata/'));
  assert.ok(!metadataReads.some((request) => request.path.endsWith('/rotation-canary')), 'canary metadata is not read');
});

test('a failed rotation stays due after the restore resets updated_time', async () => {
  const keg = fakeKeg({ verifyFails: true });
  const t = setup({ keg });
  t.vault.seed('keg-token-overpour', OLD_KEG_TOKEN, 5, daysAgo(80));
  assert.equal(await rotateSecret(t.deps, policyFor('keg-token-overpour')), 'failed');

  t.clock.now = new Date(NOW.getTime() + DAY_MS);
  assert.ok((await createSecretsDue(t.deps)()).includes('keg-token-overpour'));
  assert.equal(await rotateSecret(t.deps, policyFor('keg-token-overpour')), 'failed', 'retried the next day');

  // A newer version written by hand clears it: the restored value is now younger than actAtDays.
  const restored = t.vault.current('keg-token-overpour').version;
  t.vault.seed('keg-token-overpour', 'keg-hand-written-token-01', restored + 1, t.clock.now.toISOString());
  assert.ok(!(await createSecretsDue(t.deps)()).includes('keg-token-overpour'));
});

test('writes on: runner rotates the canary and reports failures as error', async () => {
  const t = setup({ writes: true, keg: fakeKeg({ verifyFails: true }) });
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(8));
  t.vault.seed('keg-token-overpour', OLD_KEG_TOKEN, 1, daysAgo(80));

  assert.equal(await createRotationRunner(t.deps)(jobStub(), NOW), 'error');
  assert.equal(t.vault.current('rotation-canary').version, 2);
  assert.equal(t.vault.current('keg-token-overpour').value, OLD_KEG_TOKEN);
});

test('metadata 403 → one error event per secret per local day, treated as not due', async () => {
  const t = setup({ writes: true });
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(8));
  t.vault.metadataStatus = 403;
  const secretsDue = createSecretsDue(t.deps);

  assert.deepEqual(await secretsDue(), []);
  assert.deepEqual(await secretsDue(), []);
  assert.equal(await createRotationRunner(t.deps)(jobStub(), NOW), 'ok');
  assert.deepEqual(t.vault.writes(), []);
  assert.equal(metadataErrors(t.db).length, SECRET_POLICIES.length);
  assert.equal(loginCount(t.vault), 1, 'a policy 403 on a fresh token does not log in again');
  assert.deepEqual(metadataErrors(t.db)[0], { stage: 'secret_metadata', secret: 'rotation-canary', code: 'vault_auth_failed', day: '2026-12-02' });

  t.clock.now = new Date(NOW.getTime() + DAY_MS);
  await secretsDue();
  assert.equal(metadataErrors(t.db).length, 2 * SECRET_POLICIES.length);
  assert.equal(loginCount(t.vault), 2, 'a stale token gets one fresh login');
});

test('keg token verifier calls serviceStatus with the new token', async () => {
  const seen: Array<{ url: string; auth: string | null }> = [];
  const verify = createKegTokenVerifier({
    baseUrl: 'http://keg.test',
    agent: 'bullpen',
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), auth: new Headers(init?.headers).get('Authorization') });
      return json(seen.length === 1 ? 200 : 401, seen.length === 1 ? { observed: { state: 'running' } } : { error: 'bad token' });
    }) as typeof fetch,
  });
  await verify(KEG_SERVICE, NEW_KEG_TOKEN);
  await assert.rejects(verify(KEG_SERVICE, 'keg-bad-token-value-0009'));
  assert.deepEqual(seen[0], { url: 'http://keg.test/api/services/overpour', auth: `Bearer ${NEW_KEG_TOKEN}` });
});

function loginCount(vault: FakeVault): number {
  return vault.requests.filter((request) => request.path === '/v1/auth/approle/login').length;
}

function metadataErrors(db: ReturnType<typeof openDatabase>): unknown[] {
  return db
    .prepare("SELECT payload FROM events WHERE kind = 'error' ORDER BY id")
    .all()
    .map((row) => JSON.parse(String(row['payload'])) as Record<string, unknown>)
    .filter((payload) => payload['stage'] === 'secret_metadata');
}

function jobStub() {
  return {
    id: 1, name: 'secret-rotation', kind: 'rotation' as const, schedule: 'daily 03:30', prompt: '', delivery: 'none' as const,
    active: true, directiveId: undefined, lastFireAt: undefined,
  };
}
