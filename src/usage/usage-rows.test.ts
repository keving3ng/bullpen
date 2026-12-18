import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { QueryFn } from '../leon/agent.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { meteredQuery } from './model-calls.js';
import { createUsageRowSink, usageByTicket, usageRowKey } from './usage-rows.js';
import type { UsageRow, UsageRowPoster } from './usage-rows.js';

const NOW = new Date('2026-12-18T09:30:00Z');

function coordinatorRow(sessionId: string, ticketId: string, inputTokens: number): UsageRow {
  return {
    key: usageRowKey(sessionId, ticketId), sessionId, ticketId, source: 'coordinator', model: 'claude-opus-5-5',
    inputTokens, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 200, estimatedCostUsd: 0.4, recordedAt: NOW.toISOString(),
  };
}

/** A Workbench that, like the real one, keeps each idempotency key to one row (409 on a repeat), and can be down. */
function fakeWorkbench(): UsageRowPoster & { rows: Map<string, UsageRow>; posts: number; down: boolean } {
  const bench = {
    rows: new Map<string, UsageRow>(), posts: 0, down: false,
    async post(row: UsageRow): Promise<void> {
      bench.posts += 1;
      if (bench.down) throw new Error('Workbench 503');
      if (!bench.rows.has(row.key)) bench.rows.set(row.key, row);
    },
  };
  return bench;
}

test('BULLPEN-219: a retried post and a claim transfer that reports the same session again are one Workbench row', async () => {
  const db = openDatabase(':memory:');
  const bench = fakeWorkbench();
  const errors: string[] = [];
  const sink = createUsageRowSink({ db, poster: bench, onError: (message) => errors.push(message), now: () => NOW });
  bench.down = true;
  sink.record(coordinatorRow('sess-1', 'BULLPEN-7', 100));
  await sink.flush();
  assert.equal(bench.rows.size, 0);
  assert.deepEqual(errors, ['usage row not posted: Workbench 503'], 'a failed post is reported and the row kept for the next round');
  bench.down = false;
  // The ticket's claim moved to another run, which reports the same session again (with other numbers): the first is kept.
  sink.record(coordinatorRow('sess-1', 'BULLPEN-7', 999));
  // A new session on the same ticket is real new usage: its own row.
  sink.record(coordinatorRow('sess-2', 'BULLPEN-7', 300));
  await sink.flush();
  await sink.flush();
  assert.deepEqual([...bench.rows.values()].map((row) => [row.key, row.inputTokens]), [['sess-1:BULLPEN-7', 100], ['sess-2:BULLPEN-7', 300]]);
  assert.equal(bench.posts, 3, 'one failed post, then each row once: a posted row is never sent again');
  assert.deepEqual(usageByTicket(db, NOW, 7).map((row) => [row.ticket, row.sessions, row.inputTokens]), [['BULLPEN-7', 2, 400]]);
});

test('BULLPEN-219: work with no ticket is one unattributed row per turn, also on a resumed session', async () => {
  const db = openDatabase(':memory:');
  const bench = fakeWorkbench();
  const sink = createUsageRowSink({ db, poster: bench, now: () => NOW });
  const modelUsage = { 'claude-opus-5-5': { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 30, cacheCreationInputTokens: 40, webSearchRequests: 0, costUSD: 0.25 } };
  let turn = 0;
  const query: QueryFn = () => (async function* (): AsyncGenerator<SDKMessage> {
    turn += 1;
    yield { type: 'result', subtype: 'success', is_error: false, session_id: 'leon-1', uuid: `turn-${turn}`, total_cost_usd: 0.25, modelUsage } as unknown as SDKMessage;
  })();
  const leon = meteredQuery(query, db, new Redactor(), 'leon_chat', sink);
  for (let i = 0; i < 2; i += 1) for await (const message of leon({ prompt: 'hi' })) void message;
  await sink.flush();
  assert.deepEqual([...bench.rows.values()].map((row) => [row.key, row.ticketId, row.source, row.outputTokens]),
    [['leon-1:unattributed:turn-1', null, 'leon_chat', 20], ['leon-1:unattributed:turn-2', null, 'leon_chat', 20]]);
  assert.deepEqual(usageByTicket(db, NOW, 7), [{
    ticket: 'unattributed', sessions: 1, inputTokens: 20, outputTokens: 40, cacheReadTokens: 60, cacheWriteTokens: 80, estimatedCostUsd: 0.5,
  }]);
});
