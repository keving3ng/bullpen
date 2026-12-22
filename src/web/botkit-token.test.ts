import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readBotkitToken } from './botkit-token.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';

const TOKEN_VALUE = 'botkit-token-value-206';

/** A vault-shaped error: the code is what botkit-token reads. */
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
