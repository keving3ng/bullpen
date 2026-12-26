import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHealthServer } from '../health.js';
import { SecretError } from '../secrets.js';
import { BotkitTokenUnavailableError, createBotkitTokenReader, readBotkitToken } from './botkit-token.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';

const TOKEN_VALUE = 'botkit-token-value-206';

function vaultError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

function deps(getSecret: (name: 'botkit-api-token') => Promise<string>) {
  const db = openDatabase(':memory:');
  return { db, redactor: new Redactor(), getSecret, now: () => Date.now() };
}

test('BULLPEN-206: a failed token read is retried once, logged with its timing and code, and never the value', async () => {
  let calls = 0;
  const getSecret = async (): Promise<string> => {
    calls += 1;
    if (calls === 1) throw vaultError('vault_unavailable');
    return TOKEN_VALUE;
  };
  const d = deps(getSecret);
  assert.equal(await readBotkitToken(d), TOKEN_VALUE);
  const events = listEvents(d.db, 0, 10);
  assert.equal(events.length, 1);
  assert.match(JSON.stringify(events[0]?.payload), /"code":"vault_unavailable"/);
  assert.match(JSON.stringify(events[0]?.payload), /"attempt":1/);
  assert.ok(!JSON.stringify(events).includes(TOKEN_VALUE));
});

test('BULLPEN-206: when both reads fail the error is thrown after two logged attempts', async () => {
  const d = deps(async () => { throw vaultError('vault_bad_response'); });
  await assert.rejects(readBotkitToken(d), (error: unknown) => (error as { code?: string }).code === 'vault_bad_response');
  assert.equal(listEvents(d.db, 0, 10).length, 2);
});

test('BULLPEN-206: a missing token is undefined and logs nothing', async () => {
  const d = deps(async () => { throw vaultError('vault_secret_missing'); });
  assert.equal(await readBotkitToken(d), undefined);
  assert.equal(listEvents(d.db, 0, 10).length, 0);
});

const MINUTE_MS = 60_000;

function cachedReader(initial: () => Promise<string>) {
  const vault = { reads: 0, answer: initial };
  const clock = { ms: 0 };
  const base = deps(async () => {
    vault.reads += 1;
    return vault.answer();
  });
  const read = createBotkitTokenReader({ ...base, now: () => clock.ms });
  return { db: base.db, redactor: base.redactor, vault, clock, read };
}

async function down(): Promise<string> {
  throw vaultError('vault_unavailable');
}

test('BULLPEN-354: a warm token is served from memory, concurrent reads share one vault call, and it is never served past its expiry', async () => {
  const h = cachedReader(async () => TOKEN_VALUE);
  assert.deepEqual(await Promise.all([h.read(), h.read(), h.read()]), [TOKEN_VALUE, TOKEN_VALUE, TOKEN_VALUE]);
  h.clock.ms = 5 * MINUTE_MS - 1;
  assert.equal(await h.read(), TOKEN_VALUE);
  assert.equal(h.vault.reads, 1);
  h.vault.answer = down;
  h.clock.ms = 5 * MINUTE_MS;
  await assert.rejects(h.read(), BotkitTokenUnavailableError);
});

test('BULLPEN-354: error events for failed reads are limited to one read per 5 minutes, then report what was left out', async () => {
  const h = cachedReader(down);
  await assert.rejects(h.read(), BotkitTokenUnavailableError);
  h.clock.ms = 30_000;
  await assert.rejects(h.read(), BotkitTokenUnavailableError);
  assert.equal(h.vault.reads, 4);
  assert.equal(listEvents(h.db, 0, 20).length, 2);
  h.clock.ms = 5 * MINUTE_MS;
  await assert.rejects(h.read(), BotkitTokenUnavailableError);
  const events = listEvents(h.db, 0, 20);
  assert.equal(events.length, 4);
  assert.equal(events[2]?.payload['suppressed'], 2);
});

async function statusFor(base: string, bearer: string): Promise<number> {
  return (await fetch(`${base}/internal/botkit/outbox`, { headers: { authorization: `Bearer ${bearer}` } })).status;
}

test('BULLPEN-354: wrong bearers cause no new vault read while the token is cached, and a down vault adds no event per request', async () => {
  const h = cachedReader(async () => TOKEN_VALUE);
  const botkit = { db: h.db, redactor: h.redactor, token: h.read, replies: {} as never, now: () => new Date() };
  const server = createHealthServer({ startedAt: 0, isDbOk: () => true, lastPollOkAt: () => undefined, lastSchedulerTickAt: () => undefined, now: () => 0, botkit });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}`;
  try {
    assert.equal(await statusFor(base, TOKEN_VALUE), 200);
    for (let attempt = 0; attempt < 5; attempt += 1) assert.equal(await statusFor(base, 'wrong'), 401);
    assert.equal(h.vault.reads, 1);
    h.vault.answer = down;
    h.clock.ms = 5 * MINUTE_MS;
    for (let attempt = 0; attempt < 5; attempt += 1) assert.equal(await statusFor(base, TOKEN_VALUE), 503);
    assert.equal(listEvents(h.db, 0, 50).length, 2);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('BULLPEN-577: the botkit_token event names what caused the failed vault read', async () => {
  const d = deps(async () => { throw new SecretError('vault_unavailable', 'botkit-api-token', 'http_503'); });
  await assert.rejects(readBotkitToken(d));
  const payload = listEvents(d.db, 0, 10)[0]?.payload;
  assert.deepEqual([payload?.['code'], payload?.['cause']], ['vault_unavailable', 'http_503']);
});
