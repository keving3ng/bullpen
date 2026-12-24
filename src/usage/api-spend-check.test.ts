import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { checkApiSpend } from './api-spend-check.js';

const NOW = new Date('2026-12-14T12:00:00Z');
const KEY_ID = 'apikey_test';
const ADMIN_VALUE = 'sk-ant-admin01-test-value';

function usageReport(): Response {
  const result = { model: 'claude-opus-5-6', uncached_input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } };
  return new Response(JSON.stringify({ data: [{ starting_at: '2026-12-12T00:00:00Z', results: [result] }], has_more: false }));
}

function setup(): { db: ReturnType<typeof openDatabase> } {
  const db = openDatabase(':memory:');
  db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES ('2026-12-12T08:00:00Z', 'bullpen', 'overflow_run', ?)").run(JSON.stringify({ runId: 'r1', provider: 'anthropic', costUsd: 30 }));
  return { db };
}

test('BULLPEN-172: without the admin key in the vault the check is off and calls nothing', async () => {
  const { db } = setup();
  let calls = 0;
  const ran = await checkApiSpend({
    db, redactor: new Redactor(), apiKeyId: KEY_ID, now: () => NOW,
    getAdminKey: () => Promise.resolve(undefined),
    fetch: () => { calls += 1; return Promise.resolve(usageReport()); },
  });
  assert.equal(ran, false);
  assert.equal(calls, 0);
});

test('BULLPEN-172: with the key, it prices Anthropic\'s token counts, logs ledger vs Anthropic, and never sends the key anywhere but the header', async () => {
  const { db } = setup();
  const seen: RequestInit[] = [];
  const ran = await checkApiSpend({
    db, redactor: new Redactor(), apiKeyId: KEY_ID, now: () => NOW, getAdminKey: () => Promise.resolve(ADMIN_VALUE),
    fetch: (_url, init) => { seen.push(init ?? {}); return Promise.resolve(usageReport()); },
  });
  assert.equal(ran, true);
  assert.deepEqual(seen[0]?.headers, { 'x-api-key': ADMIN_VALUE, 'anthropic-version': '2023-06-01' });
  const row = db.prepare("SELECT kind, payload FROM events WHERE payload LIKE '%api_spend_reconcile%'").get() as { kind: string; payload: string };
  const payload = JSON.parse(row.payload) as Record<string, number>;
  assert.equal(payload['adminUsd'], 24, '1M input at $4 plus 1M output at $20');
  assert.equal(payload['ledgerUsd'], 30);
  assert.equal(row.kind, 'error', '25% apart is logged at error level');
  assert.equal(row.payload.includes(ADMIN_VALUE), false);
});
