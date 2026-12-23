import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Notice, NotifyResult } from '../messaging/notifier.js';
import { createSecretReader } from '../secrets.js';
import type { SecretName } from '../secrets.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { SECRET_POLICIES, secretPolicies } from './policy.js';
import type { SecretPolicy } from './policy.js';
import { createRotationRunner, createSecretsDue, rotateSecret } from './rotate.js';
import type { RotationDeps, RotationTicket } from './rotate.js';

const TZ = 'America/Toronto';
const BAO_ADDR = 'http://bao.test:8200';
const DAY_MS = 24 * 60 * 60 * 1000;
/** 03:30 on 2026-12-02 in Toronto (UTC-5). */
const NOW = new Date('2026-12-02T08:30:00Z');
const OLD_CANARY = 'canary-old-value-0001';
const TAMPERED_VALUE = 'tampered-read-back-value-0001';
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
  /** Status every write gets (e.g. 403 for a vault policy denial); 200 applies it. */
  writeStatus = 200;
  /** The read right after a successful write returns TAMPERED_VALUE, so the read-back verify fails. */
  tamperReadBack = false;
  private justWrote = false;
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
    if (path.startsWith('/v1/kv/metadata/projects/bullpen/')) {
      // A new rotation attempt starts with a metadata read: an earlier write is no longer "just written".
      this.justWrote = false;
      return this.metadata(path.slice('/v1/kv/metadata/projects/bullpen/'.length));
    }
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
    const latest = stored.versions[stored.versions.length - 1] ?? '';
    const value = this.tamperReadBack && this.justWrote ? TAMPERED_VALUE : latest;
    this.justWrote = false;
    return json(200, { data: { data: { value } } });
  }

  private write(name: string, body: string | null): Response {
    if (this.writeStatus !== 200) return json(this.writeStatus, { errors: ['permission denied'] });
    this.beforeWrite(name);
    const parsed: unknown = JSON.parse(body ?? 'null');
    const request = parsed as { options: { cas: number }; data: { value: string } };
    const stored = this.secrets.get(name) ?? { versions: [], updatedTime: '' };
    if (request.options.cas !== stored.versions.length) {
      return json(400, { errors: ['check-and-set parameter did not match the current version'] });
    }
    stored.versions.push(request.data.value);
    this.justWrote = true;
    stored.updatedTime = this.clock.now.toISOString();
    this.secrets.set(name, stored);
    return json(200, { data: { version: stored.versions.length } });
  }
}

function setup(options: { writes?: boolean } = {}) {
  const clock = { now: NOW };
  const vault = new FakeVault(clock);
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const notices: Notice[] = [];
  const filed: RotationTicket[] = [];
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
    fileTicket: async (ticket) => {
      filed.push(ticket);
      return `BULLPEN-${700 + filed.length}`;
    },
  };
  return { clock, vault, db, redactor, notices, filed, deps };
}

function rotationStages(db: ReturnType<typeof openDatabase>, secret: string): string[] {
  const rows = db.prepare("SELECT payload FROM events WHERE kind = 'rotation' ORDER BY id").all();
  return rows
    .map((row) => JSON.parse(String(row['payload'])) as { secret?: string; stage: string })
    .filter((payload) => payload.secret === secret)
    .map((payload) => payload.stage);
}

/** A successful canary rotation already in the event log: from now on only age makes the canary due. */
function recordPriorCanaryRotation(db: ReturnType<typeof openDatabase>): void {
  db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'rotation', 'rotation', ?)")
    .run(daysAgo(30), JSON.stringify({ secret: 'rotation-canary', stage: 'rotated', fromVersion: 1, version: 2 }));
}

function errorEvents(db: ReturnType<typeof openDatabase>): Array<Record<string, unknown>> {
  return db
    .prepare("SELECT payload FROM events WHERE kind = 'error' ORDER BY id")
    .all()
    .map((row) => JSON.parse(String(row['payload'])) as Record<string, unknown>);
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

test('canary younger than actAtDays, after a prior successful rotation → not_due, no write', async () => {
  const t = setup();
  recordPriorCanaryRotation(t.db);
  t.vault.seed('rotation-canary', OLD_CANARY, 3, daysAgo(6));
  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'not_due');
  assert.deepEqual(t.vault.writes(), []);
});

test('writes on and no prior successful canary rotation → the canary rotates even at age 0', async () => {
  const t = setup();
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(0));
  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'rotated');
  assert.equal(t.vault.current('rotation-canary').version, 2);
  // The proof run is the job's business, not the heartbeat's: a fresh canary is never reported due.
  assert.deepEqual(await createSecretsDue(t.deps)(), []);
});

test('after a successful canary rotation it waits for actAtDays again', async () => {
  const t = setup();
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(0));
  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'rotated');
  t.clock.now = new Date(NOW.getTime() + DAY_MS);
  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'not_due');
  t.clock.now = new Date(NOW.getTime() + 7 * DAY_MS);
  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'rotated');
  assert.equal(t.vault.current('rotation-canary').version, 3);
});

test('writes off → the canary never rotates, prior success or not', async () => {
  const t = setup({ writes: false });
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(0));
  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'not_due');
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(30));
  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'not_due');
  assert.equal(await createRotationRunner(t.deps)(jobStub(), NOW), 'ok');
  assert.deepEqual(t.vault.writes(), []);
});

test('a failed proof rotation is retried on the next run until one succeeds', async () => {
  const t = setup();
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(0));
  t.vault.writeStatus = 403;
  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'failed');
  t.vault.writeStatus = 200;
  t.clock.now = new Date(NOW.getTime() + DAY_MS);
  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'rotated');
});

test('a vault write denial (403) logs an error and the job carries on to every other secret', async () => {
  const t = setup();
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(8));
  t.vault.seed('github-token', 'github-token-value-0001', 2, daysAgo(80));
  t.vault.writeStatus = 403;

  assert.equal(await createRotationRunner(t.deps)(jobStub(), NOW), 'error');

  assert.equal(t.vault.current('rotation-canary').value, OLD_CANARY);
  assert.deepEqual(rotationStages(t.db, 'rotation-canary'), ['minted', 'store_failed']);
  const failure = errorEvents(t.db).find((payload) => payload['stage'] === 'rotation_store');
  assert.deepEqual(failure, { stage: 'rotation_store', secret: 'rotation-canary', code: 'vault_auth_failed' });
  assert.equal(t.notices[0]?.ref, 'rotation:rotation-canary');
  const run = t.db.prepare("SELECT payload FROM events WHERE kind = 'rotation' AND json_extract(payload, '$.stage') = 'run'").get();
  const outcomes = (JSON.parse(String(run?.['payload'])) as { outcomes: Record<string, string> }).outcomes;
  assert.equal(outcomes['rotation-canary'], 'failed');
  assert.equal(outcomes['github-token'], 'manual_due');
});

test('a notifier that throws during a failed rotation is logged and never crashes the job', async () => {
  const t = setup();
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(8));
  t.vault.writeStatus = 403;
  t.deps.notifier = { notify: async () => { throw new Error('telegram down'); } };
  assert.equal(await createRotationRunner(t.deps)(jobStub(), NOW), 'error');
  assert.ok(rotationStages(t.db, 'rotation-canary').includes('notice_failed'));
});

test('verify failure restores previous version + exception', async () => {
  const t = setup();
  t.vault.seed('rotation-canary', OLD_CANARY, 5, daysAgo(8));
  t.vault.tamperReadBack = true;

  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'failed');

  const current = t.vault.current('rotation-canary');
  assert.equal(current.version, 7, 'new value written as v6, previous value restored as v7');
  assert.equal(current.value, OLD_CANARY);
  assert.deepEqual(rotationStages(t.db, 'rotation-canary'), ['minted', 'stored', 'verify_failed', 'restored']);
  assert.equal(t.notices.length, 1);
  assert.equal(t.notices[0]?.kind, 'exception');
  assert.equal(t.notices[0]?.ref, 'rotation:rotation-canary');
});

test('manual secret 80 days old → secretsDue, no write', async () => {
  const t = setup();
  recordPriorCanaryRotation(t.db);
  t.vault.seed('github-token', 'github-token-value-0001', 2, daysAgo(80));
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(1));
  t.vault.seed('keg-minter-token', 'keg-minter-value-0001', 1, daysAgo(10));
  t.vault.seed('claude-oauth-token', 'claude-oauth-value-0001', 1, daysAgo(100));
  t.vault.seed('telegram-bot-token', 'telegram-bot-value-0001', 1, daysAgo(100));
  t.vault.seed('anthropic-overflow-key', 'overflow-key-value-0001', 1, daysAgo(100));

  assert.deepEqual(await createSecretsDue(t.deps)(), ['github-token']);
  assert.equal(await rotateSecret(t.deps, policyFor('github-token')), 'manual_due');
  assert.equal(await createRotationRunner(t.deps)(jobStub(), NOW), 'ok');
  assert.deepEqual(t.vault.writes(), []);
  assert.deepEqual(t.notices, []);
});

test('the Keg minter token is manual: a 351-day-old one is reported due and never written', async () => {
  const t = setup();
  recordPriorCanaryRotation(t.db);
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(1));
  t.vault.seed('keg-minter-token', 'keg-minter-value-0001', 1, daysAgo(351));
  assert.deepEqual(policyFor('keg-minter-token'), { name: 'keg-minter-token', provider: 'manual', maxAgeDays: 365, actAtDays: 351 });
  assert.ok((await createSecretsDue(t.deps)()).includes('keg-minter-token'));
  assert.equal(await rotateSecret(t.deps, policyFor('keg-minter-token')), 'manual_due');
  assert.deepEqual(t.vault.writes(), []);
});

test('rotation writes only the canary: every other policy is manual and no Keg service token is listed', () => {
  const written = SECRET_POLICIES.filter((policy) => policy.provider !== 'manual').map((policy) => policy.name);
  assert.deepEqual(written, ['rotation-canary']);
  assert.ok(!SECRET_POLICIES.some((policy) => policy.name.startsWith('keg-token-')));
});

test('CAS conflict → failed, value untouched', async () => {
  const t = setup();
  t.vault.seed('rotation-canary', OLD_CANARY, 4, daysAgo(8));
  t.vault.beforeWrite = (name) => {
    t.vault.beforeWrite = () => undefined;
    t.vault.secrets.get(name)?.versions.push('concurrent-writer-value-01');
  };

  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'failed');

  assert.equal(t.vault.current('rotation-canary').value, 'concurrent-writer-value-01');
  assert.deepEqual(rotationStages(t.db, 'rotation-canary'), ['minted', 'store_failed']);
  assert.equal(t.notices[0]?.kind, 'exception');
});

test('no rotation event contains the value', async () => {
  const t = setup();
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(8));
  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'rotated');
  const firstNew = t.vault.current('rotation-canary').value;
  t.vault.tamperReadBack = true;
  t.clock.now = new Date(NOW.getTime() + 8 * DAY_MS);
  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'failed');

  const values = [OLD_CANARY, firstNew, TAMPERED_VALUE];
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
  const t = setup({ writes: false });
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(8));
  t.vault.seed('github-token', 'github-token-value-0001', 1, daysAgo(80));

  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'not_due');
  assert.equal(await rotateSecret(t.deps, policyFor('github-token')), 'manual_due');
  assert.equal(await createRotationRunner(t.deps)(jobStub(), NOW), 'ok');

  assert.deepEqual(t.vault.writes(), []);
  assert.deepEqual(await createSecretsDue(t.deps)(), ['github-token']);
  const metadataReads = t.vault.requests.filter((request) => request.path.startsWith('/v1/kv/metadata/'));
  assert.ok(!metadataReads.some((request) => request.path.endsWith('/rotation-canary')), 'canary metadata is not read');
});

test('a failed rotation stays due after the restore resets updated_time', async () => {
  const t = setup();
  recordPriorCanaryRotation(t.db);
  t.vault.seed('rotation-canary', OLD_CANARY, 5, daysAgo(8));
  t.vault.tamperReadBack = true;
  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'failed');

  t.clock.now = new Date(NOW.getTime() + DAY_MS);
  assert.ok((await createSecretsDue(t.deps)()).includes('rotation-canary'));
  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'failed', 'retried the next day');

  // A newer version written by hand clears it: the restored value is now younger than actAtDays.
  const restored = t.vault.current('rotation-canary').version;
  t.vault.seed('rotation-canary', 'canary-hand-written-0001', restored + 1, t.clock.now.toISOString());
  assert.ok(!(await createSecretsDue(t.deps)()).includes('rotation-canary'));
});

test('writes on: runner rotates the canary and reports failures as error', async () => {
  const t = setup({ writes: true });
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(8));
  assert.equal(await createRotationRunner(t.deps)(jobStub(), NOW), 'ok');
  assert.equal(t.vault.current('rotation-canary').version, 2);

  const rotatedValue = t.vault.current('rotation-canary').value;
  t.vault.tamperReadBack = true;
  t.clock.now = new Date(NOW.getTime() + 8 * DAY_MS);
  assert.equal(await createRotationRunner(t.deps)(jobStub(), t.clock.now), 'error');
  assert.equal(t.vault.current('rotation-canary').value, rotatedValue, 'the failed rotation restored the previous value');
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

test('secretPolicies sets the canary max and act-at age, leaving every other policy alone', () => {
  const policies = secretPolicies(14);
  assert.deepEqual(policies.find((policy) => policy.name === 'rotation-canary'), { name: 'rotation-canary', provider: 'random', maxAgeDays: 14, actAtDays: 14 });
  assert.deepEqual(policies.filter((policy) => policy.name !== 'rotation-canary'), SECRET_POLICIES.filter((policy) => policy.name !== 'rotation-canary'));
  assert.deepEqual(secretPolicies(7), SECRET_POLICIES);
});

test('a configured canary age drives both the job and the heartbeat', async () => {
  const t = setup();
  recordPriorCanaryRotation(t.db);
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(8));
  const deps = { ...t.deps, policies: secretPolicies(14) };
  assert.deepEqual(await createSecretsDue(deps)(), []);
  assert.equal(await createRotationRunner(deps)(jobStub(), NOW), 'ok');
  assert.deepEqual(t.vault.writes(), []);
  t.clock.now = new Date(NOW.getTime() + 6 * DAY_MS);
  assert.deepEqual(await createSecretsDue(deps)(), ['rotation-canary']);
});

test('rotation event payloads carry only the secret name, stage and KV versions (plus an error code)', async () => {
  const t = setup();
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(8));
  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'rotated');
  t.vault.tamperReadBack = true;
  t.clock.now = new Date(NOW.getTime() + 8 * DAY_MS);
  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'failed');
  t.vault.writeStatus = 403;
  t.clock.now = new Date(NOW.getTime() + 9 * DAY_MS);
  assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'failed');

  const allowed = new Set(['secret', 'stage', 'fromVersion', 'version', 'cas', 'error', 'code']);
  const payloads = t.db.prepare("SELECT payload FROM events WHERE actor = 'rotation'").all()
    .map((row) => JSON.parse(String(row['payload'])) as Record<string, unknown>);
  assert.ok(payloads.length > 8);
  for (const payload of payloads) {
    for (const key of Object.keys(payload)) assert.ok(allowed.has(key), `unexpected payload key ${key}`);
    for (const key of ['fromVersion', 'version', 'cas'].filter((candidate) => candidate in payload)) assert.equal(typeof payload[key], 'number', key);
  }
});

test('github-token-infra has the same manual 90-day policy as github-token (BULLPEN-61)', () => {
  const github = SECRET_POLICIES.find((policy) => policy.name === 'github-token');
  const infra = SECRET_POLICIES.find((policy) => policy.name === 'github-token-infra');
  assert.ok(github !== undefined && infra !== undefined);
  assert.deepEqual({ ...infra, name: 'github-token' }, github);
  assert.equal(infra.maxAgeDays, 90);
});

test('BULLPEN-63: github-keg-cli-token is manual at 90 days; absent it is skipped quietly, stored it is reported due', async () => {
  assert.deepEqual(policyFor('github-keg-cli-token'), { name: 'github-keg-cli-token', provider: 'manual', maxAgeDays: 90, actAtDays: 76, mayBeAbsent: true });
  const t = setup();
  recordPriorCanaryRotation(t.db);
  t.vault.seed('rotation-canary', OLD_CANARY, 1, daysAgo(1));
  assert.ok(!(await createSecretsDue(t.deps)()).includes('github-keg-cli-token'));
  assert.ok(!metadataErrors(t.db).some((payload) => (payload as Record<string, unknown>)['secret'] === 'github-keg-cli-token'), 'absent CLI token logged an error');
  await createSecretsDue(t.deps)();
  const notes = t.db.prepare("SELECT payload FROM events WHERE kind = 'warn' AND actor = 'rotation'").all().map((row) => JSON.parse(String(row['payload'])) as Record<string, unknown>);
  assert.equal(notes.filter((payload) => payload['secret'] === 'github-keg-cli-token').length, 1, 'BULLPEN-57: noted once, not on every check');
  assert.ok(notes.some((payload) => payload['secret'] === 'anthropic-overflow-key'), 'BULLPEN-57: the optional overflow key is noted, not errored');
  assert.ok(metadataErrors(t.db).some((payload) => (payload as Record<string, unknown>)['secret'] === 'github-token'), 'other absent secrets still log');
  t.vault.seed('github-keg-cli-token', 'github_pat_readonly-0001', 1, daysAgo(80));
  assert.ok((await createSecretsDue(t.deps)()).includes('github-keg-cli-token'));
  assert.equal(await rotateSecret(t.deps, policyFor('github-keg-cli-token')), 'manual_due');
  assert.deepEqual(t.vault.writes(), []);
});

test('LEON-LOG-10: a failed rotation files one ticket, asks Kevin when only he can fix it, and never sits only in the log', async () => {
  const cases: Array<[string, (t: ReturnType<typeof setup>) => void, boolean]> = [
    ['the vault refuses the write (403)', (t) => { t.vault.writeStatus = 403; }, true],
    ['a concurrent writer wins the check-and-set', (t) => {
      t.vault.beforeWrite = (name) => {
        t.vault.beforeWrite = () => undefined;
        t.vault.secrets.get(name)?.versions.push('concurrent-writer-value-01');
      };
    }, false],
    ['verify fails and the old value is restored', (t) => { t.vault.tamperReadBack = true; }, false],
    ['verify fails and the restore is refused', (t) => {
      t.vault.tamperReadBack = true;
      t.vault.beforeWrite = () => {
        t.vault.beforeWrite = () => undefined;
        t.vault.writeStatus = 403;
      };
    }, true],
  ];
  for (const [name, breakIt, kevinOnly] of cases) {
    const t = setup();
    t.vault.seed('rotation-canary', OLD_CANARY, 3, daysAgo(8));
    breakIt(t);
    assert.equal(await rotateSecret(t.deps, policyFor('rotation-canary')), 'failed', name);
    t.clock.now = new Date(NOW.getTime() + DAY_MS);
    await rotateSecret(t.deps, policyFor('rotation-canary'));
    assert.equal(t.filed.length, 1, `${name}: one ticket, the repeat adds none`);
    const questions = t.notices.filter((notice) => notice.kind === 'question');
    assert.equal(questions.length > 0, kevinOnly, `${name}: a question only when only Kevin can fix it`);
    for (const question of questions) assert.ok((question.buttons ?? []).length >= 2, `${name}: the question has options`);
    for (const notice of t.notices) assert.deepEqual(notice.tickets?.map((ticket) => ticket.id), ['BULLPEN-701'], `${name}: every notice names the ticket, so none is log-only`);
  }
});
