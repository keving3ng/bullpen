import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyModelSettings, roleModel } from './model-roles.js';
import { restoreModelSettings, runModelSettingsSync, refreshModelSettings } from './model-settings-sync.js';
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
    db, redactor, baseUrl: 'http://boardroom.test', token: async () => 'made-up-token',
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
