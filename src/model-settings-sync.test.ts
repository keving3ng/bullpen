import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyModelSettings, roleModel } from './model-roles.js';
import { boardroomUrlSource, refreshModelSettings, restoreModelSettings, runModelSettingsSync } from './model-settings-sync.js';
import { openDatabase } from './store/db.js';
import { listEvents } from './store/events.js';
import { Redactor } from './store/redact.js';

const NEVER = new AbortController().signal;

test('BULLPEN-639: Boardroom settings are read with the token, survive a restart and an outage, and an outage only warns', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const asked: string[] = [];
  let answer = new Response(JSON.stringify({ revision: 2, models: { leon: 'sonnet' }, choices: {}, history: [] }));
  const deps = {
    db, redactor, baseUrl: async () => 'http://boardroom.test', token: async () => 'made-up-token',
    fetch: (async (url: URL, init: RequestInit) => {
      asked.push(`${url.href} ${new Headers(init.headers).get('authorization') ?? ''}`);
      return answer;
    }) as unknown as typeof fetch,
  };
  await refreshModelSettings(deps, NEVER);
  assert.deepEqual(asked, ['http://boardroom.test/model-settings Bearer made-up-token']);
  applyModelSettings({ revision: 0, models: {} });
  restoreModelSettings(deps);
  assert.equal(roleModel('leon').model, 'claude-sonnet-5-6');

  answer = new Response('down', { status: 503 });
  const stop = new AbortController();
  const running = runModelSettingsSync(deps, stop.signal);
  await new Promise((resolve) => setTimeout(resolve, 20));
  stop.abort();
  await running;
  assert.equal(roleModel('leon').model, 'claude-sonnet-5-6');
  assert.deepEqual(listEvents(db, 0, 10).map((event) => [event.kind, event.payload['message']]), [['warn', 'Boardroom answered 503']]);
  applyModelSettings({ revision: 0, models: {} });
});

test('BULLPEN-639: the Boardroom address is the variable, else the vault secret, else off; a change needs no restart', async () => {
  const missing = Object.assign(new Error('secret boardroom-settings-url: vault_secret_missing'), { code: 'vault_secret_missing' });
  let saved: string | Error = missing;
  const fromVault = async (): Promise<string> => {
    if (saved instanceof Error) throw saved;
    return saved;
  };
  assert.equal(await boardroomUrlSource('http://env.test', fromVault)(), 'http://env.test');
  const source = boardroomUrlSource(undefined, fromVault);
  assert.equal(await source(), undefined);
  saved = 'https://vault.test\n';
  assert.equal(await source(), 'https://vault.test');
  saved = 'file:///etc/passwd';
  await assert.rejects(source(), /not an http or https URL/);

  const db = openDatabase(':memory:');
  applyModelSettings({ revision: 3, models: { leon: 'haiku' } });
  saved = missing;
  const stop = new AbortController();
  const running = runModelSettingsSync({ db, redactor: new Redactor(), fetch, baseUrl: source, token: async () => 'made-up-token' }, stop.signal);
  await new Promise((resolve) => setTimeout(resolve, 20));
  stop.abort();
  await running;
  assert.deepEqual([roleModel('leon').model, listEvents(db, 0, 10)], ['claude-opus-5-6', []]);
});
