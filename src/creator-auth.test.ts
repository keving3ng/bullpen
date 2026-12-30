import { test } from 'node:test';
import assert from 'node:assert/strict';
import { epochSecondsField } from './clients/workbench.js';
import { createAuthCutoverSource, creatorNameBelievable, NO_CUTOVER, parseAuthInfo, sqliteAuthCutoverStore, UNKNOWN_CUTOVER } from './creator-auth.js';
import type { WorkbenchTicket } from './clients/workbench.js';
import { refuseUntrustedSelfTicket } from './dispatch-authority.js';
import { openDatabase } from './store/db.js';
import type { AuthCutover } from './creator-auth.js';
import { isTrustedCreator } from './triage/provenance.js';

const CUTOVER: AuthCutover = { since: 1000 };

test('creatorNameBelievable: with no cutover every ticket is believable (behaviour unchanged)', () => {
  for (const fields of [{}, { createdByAuthenticated: false, createdAt: 5000 }, { createdAt: 0 }]) {
    assert.equal(creatorNameBelievable(fields, NO_CUTOVER), true, JSON.stringify(fields));
  }
});

test('creatorNameBelievable: after the cutover only authenticated or older tickets', () => {
  assert.equal(creatorNameBelievable({ createdByAuthenticated: true, createdAt: 5000 }, CUTOVER), true);
  assert.equal(creatorNameBelievable({ createdByAuthenticated: true }, CUTOVER), true);
  assert.equal(creatorNameBelievable({ createdByAuthenticated: false, createdAt: 999 }, CUTOVER), true);
  assert.equal(creatorNameBelievable({ createdByAuthenticated: false, createdAt: 1000 }, CUTOVER), false);
  assert.equal(creatorNameBelievable({ createdByAuthenticated: false, createdAt: 5000 }, CUTOVER), false);
  assert.equal(creatorNameBelievable({}, CUTOVER), false, 'missing fields after the cutover');
  assert.equal(creatorNameBelievable({ createdAt: 0 }, CUTOVER), false, 'created_at 0 is missing, not old');
  assert.equal(creatorNameBelievable({ createdAt: Number.NaN }, CUTOVER), false);
});

test('isTrustedCreator: needs both the trust list and, after the cutover, authentication or age', () => {
  const ticket = { createdBy: 'claude-mac', createdByAuthenticated: false, createdAt: 5000 };
  assert.equal(isTrustedCreator(ticket, NO_CUTOVER), true);
  assert.equal(isTrustedCreator(ticket, CUTOVER), false);
  assert.equal(isTrustedCreator({ ...ticket, createdByAuthenticated: true }, CUTOVER), true);
  assert.equal(isTrustedCreator({ ...ticket, createdAt: 10 }, CUTOVER), true);
  assert.equal(isTrustedCreator({ ...ticket, createdBy: 'github-sync', createdByAuthenticated: true, createdAt: 10 }, CUTOVER), false);
  assert.equal(isTrustedCreator({ ...ticket, createdBy: 'github-sync' }, NO_CUTOVER), false);
});

test('parseAuthInfo: mode off is no cutover; authenticated_since as seconds, milliseconds or ISO', () => {
  assert.deepEqual(parseAuthInfo({ mode: 'off', authenticated_since: 1000 }), NO_CUTOVER);
  assert.deepEqual(parseAuthInfo({ mode: 'off' }), NO_CUTOVER);
  assert.deepEqual(parseAuthInfo({ mode: 'warn', authenticated_since: 1_796_000_000 }), { since: 1_796_000_000 });
  assert.deepEqual(parseAuthInfo({ mode: 'enforce', authenticated_since: 1_796_000_000_000 }), { since: 1_796_000_000 });
  assert.deepEqual(parseAuthInfo({ mode: 'warn', authenticated_since: '2026-12-04T00:00:00Z' }), { since: Date.parse('2026-12-04T00:00:00Z') / 1000 });
});

test('parseAuthInfo: anything else is unreadable', () => {
  for (const payload of [undefined, null, 'off', [], {}, { mode: 'warn' }, { mode: 'warn', authenticated_since: 'soon' }, { mode: 'warn', authenticated_since: -1 }]) {
    assert.equal(parseAuthInfo(payload), undefined, JSON.stringify(payload));
  }
});

function clock(): { now: () => number; advance: (ms: number) => void } {
  let t = 0;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test('BULLPEN-802: a missing auth info endpoint with no stored cutover reads as unknown; a stored cutover is kept', async () => {
  const c = clock();
  const failures: string[] = [];
  const source = createAuthCutoverSource({
    read: async () => { throw new Error('404'); }, isAbsent: () => true, now: c.now, ttlMs: 10, onReadFailure: (reason) => failures.push(reason),
  });
  assert.deepEqual(await source(), UNKNOWN_CUTOVER);
  c.advance(10);
  assert.deepEqual(await source(), UNKNOWN_CUTOVER);
  const stored = createAuthCutoverSource({ read: async () => { throw new Error('404'); }, isAbsent: () => true, store: { load: () => ({ since: 1000 }), save: () => undefined } });
  assert.deepEqual(await stored(), { since: 1000 });
  assert.deepEqual(failures, ['absent'], 'a repeated failure is reported once');
});

test('source: with no cutover ever seen, an unreachable or unreadable answer fails closed (only authenticated creators)', async () => {
  for (const read of [async () => { throw new Error('down'); }, async () => ({ mode: 'enforce' }), async () => ({})]) {
    const cutover = await createAuthCutoverSource({ read, isAbsent: () => false })();
    assert.deepEqual(cutover, UNKNOWN_CUTOVER);
    assert.equal(creatorNameBelievable({ createdByAuthenticated: false, createdAt: 1 }, cutover), false);
    assert.equal(creatorNameBelievable({ createdByAuthenticated: true, createdAt: 1 }, cutover), true);
    assert.equal(isTrustedCreator({ createdBy: 'human', createdAt: 1 }, cutover), false);
  }
});

test('source: caches a read for the TTL, then reads again', async () => {
  const c = clock();
  let reads = 0;
  const source = createAuthCutoverSource({ read: async () => { reads += 1; return { mode: 'warn', authenticated_since: 1000 + reads }; }, now: c.now, ttlMs: 100 });
  assert.deepEqual(await source(), { since: 1001 });
  c.advance(99);
  assert.deepEqual(await source(), { since: 1001 });
  c.advance(1);
  assert.deepEqual(await source(), { since: 1002 });
  assert.equal(reads, 2);
});

test('source: fails closed to the last cutover seen when a later read fails or is unreadable', async () => {
  const c = clock();
  const answers: Array<() => unknown> = [
    () => ({ mode: 'warn', authenticated_since: 1000 }),
    () => { throw new Error('down'); },
    () => ({ mode: 'warn' }),
    () => ({ mode: 'off' }),
  ];
  const failures: string[] = [];
  const source = createAuthCutoverSource({ read: async () => (answers.shift() ?? (() => undefined))(), now: c.now, ttlMs: 10, onReadFailure: (reason) => failures.push(reason) });
  assert.deepEqual(await source(), CUTOVER);
  c.advance(10);
  assert.deepEqual(await source(), CUTOVER, 'unreachable keeps the last cutover');
  c.advance(10);
  assert.deepEqual(await source(), CUTOVER, 'unreadable keeps the last cutover');
  c.advance(10);
  assert.deepEqual(await source(), NO_CUTOVER, 'Workbench back to off');
  assert.deepEqual(failures, ['unreachable', 'unreadable']);
});

test('source: concurrent callers share one read', async () => {
  let reads = 0;
  const source = createAuthCutoverSource({ read: async () => { reads += 1; return { mode: 'warn', authenticated_since: 1000 }; } });
  const results = await Promise.all([source(), source(), source()]);
  assert.deepEqual(results, [CUTOVER, CUTOVER, CUTOVER]);
  assert.equal(reads, 1);
});

test('source: a failed read is reused for the TTL instead of asking Workbench on every call', async () => {
  const c = clock();
  let reads = 0;
  const source = createAuthCutoverSource({ read: async () => { reads += 1; throw new Error('down'); }, now: c.now, ttlMs: 100 });
  await source();
  c.advance(50);
  await source();
  assert.equal(reads, 1);
  c.advance(50);
  await source();
  assert.equal(reads, 2);
});

test('source: the last cutover seen survives a restart, so a failed read after it still fails closed', async () => {
  const db = openDatabase(':memory:');
  const store = sqliteAuthCutoverStore(db);
  assert.equal(store.load(), undefined);
  const first = createAuthCutoverSource({ read: async () => ({ mode: 'warn', authenticated_since: 1000 }), store });
  assert.deepEqual(await first(), CUTOVER);
  const restarted = createAuthCutoverSource({ read: async () => { throw new Error('down'); }, store: sqliteAuthCutoverStore(db) });
  assert.deepEqual(await restarted(), CUTOVER);
  await createAuthCutoverSource({ read: async () => ({ mode: 'off' }), store })();
  assert.deepEqual(store.load(), NO_CUTOVER);
  const afterOff = createAuthCutoverSource({ read: async () => { throw new Error('down'); }, store });
  assert.deepEqual(await afterOff(), NO_CUTOVER);
});

test('BULLPEN-225: a cutover whose save failed is saved at the next read, so a restart still fails closed to it', async () => {
  const saved: AuthCutover[] = [];
  let failures = 1;
  const store = {
    load: () => saved.at(-1),
    save: (cutover: AuthCutover) => {
      if (failures-- > 0) throw new Error('database is locked');
      saved.push(cutover);
    },
  };
  const read = createAuthCutoverSource({ read: async () => ({ mode: 'warn', authenticated_since: 1000 }), store, ttlMs: 0 });
  assert.deepEqual(await read(), CUTOVER);
  assert.deepEqual(saved, []);
  for (let i = 0; i < 2; i += 1) assert.deepEqual(await read(), CUTOVER);
  assert.deepEqual(saved, [CUTOVER], 'saved once, then left alone');
});

test('epochSecondsField: one parser for created_at and authenticated_since (seconds, milliseconds, ISO)', () => {
  assert.equal(epochSecondsField(1_796_000_000), 1_796_000_000);
  assert.equal(epochSecondsField(1_796_000_000_000), 1_796_000_000);
  assert.equal(epochSecondsField('2026-12-04T00:00:00Z'), Date.parse('2026-12-04T00:00:00Z') / 1000);
  assert.equal(epochSecondsField('2026-12-04T05:00:00+05:00'), Date.parse('2026-12-04T00:00:00Z') / 1000);
  for (const bad of ['2026-12-04T00:00:00', '2026-12-04', 0, -5, Number.NaN, '', 'soon', null, undefined, true]) assert.equal(epochSecondsField(bad), undefined, String(bad));
});

test('parseAuthInfo: an explicit authenticated_since null is no cutover in warn and enforce (BENCH-85 contract)', () => {
  assert.deepEqual(parseAuthInfo({ mode: 'warn', login_configured: true, authenticated_since: null }), NO_CUTOVER);
  assert.deepEqual(parseAuthInfo({ mode: 'enforce', authenticated_since: null }), NO_CUTOVER);
});

test('source: Workbench in warn with authenticated_since null keeps every trusted creator believable', async () => {
  const source = createAuthCutoverSource({ read: async () => ({ mode: 'warn', login_configured: true, authenticated_since: null }) });
  const cutover = await source();
  assert.deepEqual(cutover, NO_CUTOVER);
  assert.equal(creatorNameBelievable({ createdByAuthenticated: false, createdAt: 1_796_000_000 }, cutover), true);
});

test('BULLPEN-802: an unauthenticated "human" is not believed when Workbench has no auth-info and no cutover is stored', async () => {
  const cutover = await createAuthCutoverSource({ read: async () => { throw new Error('404'); }, isAbsent: () => true })();
  const ticket: WorkbenchTicket = { id: 'BULLPEN-1', projectId: 'bullpen', title: 't', description: '', acceptance: '', status: 'ready', version: 1, labels: [], priority: 2, createdBy: 'human', createdByAuthenticated: false, createdAt: 1_900_000_000 };
  assert.notEqual(refuseUntrustedSelfTicket(ticket, 'bullpen', [], [], cutover), undefined, `no refusal for an unauthenticated "human" (cutover ${JSON.stringify(cutover)})`);
});
