import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { QueryFn } from '../leon/agent.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { meteredQuery } from './model-calls.js';
import { createUsageRowSink, unknownUsage, usageBySource, usageByTicket, usageRowKey } from './usage-rows.js';
import type { UsageRow, UsageRowPoster } from './usage-rows.js';
import { quietRetries } from '../quiet-retries.js';
import { createWorkbenchOutbox } from '../workbench-outbox.js';

const NOW = new Date('2026-12-18T09:30:00Z');

function coordinatorRow(sessionId: string, ticketId: string, inputTokens: number): UsageRow {
  return {
    key: usageRowKey(sessionId, ticketId), sessionId, ticketId, source: 'coordinator', runId: 'run-1', attempt: 1, chosenModel: 'claude-sonnet-5-6', model: 'claude-opus-5-6',
    inputTokens, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 200, estimatedCostUsd: 0.4, modelUsage: null, flags: [], recordedAt: NOW.toISOString(),
  };
}

function fakeWorkbench(): UsageRowPoster & { rows: Map<string, UsageRow>; posts: number; down: boolean; refuse: Set<string> } {
  const bench = {
    rows: new Map<string, UsageRow>(), posts: 0, down: false, refuse: new Set<string>(),
    async post(row: UsageRow): Promise<'taken' | 'refused'> {
      bench.posts += 1;
      if (bench.down) throw new Error('Workbench 503');
      if (bench.refuse.has(row.key)) return 'refused';
      const held = bench.rows.get(row.key);
      if (held === undefined) bench.rows.set(row.key, row);
      else bench.rows.set(row.key, Object.fromEntries(Object.entries(held).map(([field, value]) => [field, value ?? row[field as keyof UsageRow]])) as unknown as UsageRow);
      return 'taken';
    },
  };
  return bench;
}

test('BULLPEN-219: a retried post and a claim transfer that reports the same session again are one Workbench row', async () => {
  const db = openDatabase(':memory:');
  const bench = fakeWorkbench();
  const errors: string[] = [];
  const outbox = createWorkbenchOutbox(quietRetries(db));
  const sink = createUsageRowSink({ db, outbox, poster: bench, onError: (message) => errors.push(message), now: () => NOW });
  bench.down = true;
  sink.record(coordinatorRow('sess-1', 'BULLPEN-7', 100));
  await outbox.flush();
  assert.equal(bench.rows.size, 0);
  assert.deepEqual(errors, ['usage row not posted: Workbench 503'], 'a failed post is reported and the row kept for the next round');
  bench.down = false;
  sink.record(coordinatorRow('sess-1', 'BULLPEN-7', 999));
  sink.record(coordinatorRow('sess-2', 'BULLPEN-7', 300));
  await outbox.flush();
  await outbox.flush();
  assert.deepEqual([...bench.rows.values()].map((row) => [row.key, row.inputTokens]), [['sess-1:BULLPEN-7', 100], ['sess-2:BULLPEN-7', 300]]);
  assert.equal(bench.posts, 3, 'one failed post, then each row once: a posted row is never sent again');
  assert.deepEqual(usageByTicket(db, NOW, 7).map((row) => [row.ticket, row.sessions, row.inputTokens]), [['BULLPEN-7', 2, 400]]);
  bench.down = true;
  sink.record(coordinatorRow('sess-3', 'BULLPEN-7', 1));
  await outbox.flush();
  assert.equal(errors.length, 2, 'the same outage after a recovery is told again');
});

test('BULLPEN-219: an attempt stored unknown at its start is filled once by its end, keeps its first time, and is re-sent only when filled', async () => {
  const db = openDatabase(':memory:');
  const bench = fakeWorkbench();
  let now = NOW;
  const outbox = createWorkbenchOutbox(quietRetries(db));
  const sink = createUsageRowSink({ db, outbox, poster: bench, now: () => now });
  const started = { ...coordinatorRow('sess-5', 'BULLPEN-7', 0), ...unknownUsage() };
  sink.record(started);
  await outbox.flush();
  assert.equal(bench.rows.get('sess-5:BULLPEN-7')?.inputTokens, null, 'a crash here still leaves the attempt, unknown, on Workbench');
  now = new Date(NOW.getTime() + 60_000);
  const ended = { ...coordinatorRow('sess-5', 'BULLPEN-7', 100), recordedAt: now.toISOString() };
  sink.record(ended);
  sink.record({ ...ended, inputTokens: 999 });
  await outbox.flush();
  assert.deepEqual(bench.rows.get('sess-5:BULLPEN-7'), { ...ended, recordedAt: NOW.toISOString() }, 'filled, never changed, first time kept (BENCH-237 refuses another)');
  assert.equal(bench.posts, 2, 'the start, then the fill once; a repeat that fills nothing is not sent');
});

test('BULLPEN-219: a fill that arrives while the row is being sent is sent too', async () => {
  const db = openDatabase(':memory:');
  const bench = fakeWorkbench();
  const ended = coordinatorRow('sess-6', 'BULLPEN-7', 100);
  const poster: UsageRowPoster = {
    async post(row) {
      await Promise.resolve();
      if (row.inputTokens === null) sink.record(ended);
      return bench.post(row);
    },
  };
  const outbox = createWorkbenchOutbox(quietRetries(db));
  const sink = createUsageRowSink({ db, outbox, poster, now: () => NOW });
  sink.record({ ...ended, ...unknownUsage() });
  await outbox.flush();
  assert.equal(bench.rows.get(ended.key)?.inputTokens, 100);
});

test('BULLPEN-387: an interrupted row reported again with a real result line takes the measured counts and drops its flags', async () => {
  const db = openDatabase(':memory:');
  const posted = new Map<string, UsageRow>();
  const outbox = createWorkbenchOutbox(quietRetries(db));
  const sink = createUsageRowSink({ db, outbox, poster: { async post(row) { posted.set(row.key, row); return 'taken'; } }, now: () => NOW });
  const interrupted: UsageRow = { ...coordinatorRow('sess-9', 'BULLPEN-7', 7), outputTokens: null, flags: ['interrupted', 'output_placeholder'] };
  sink.record(interrupted);
  await outbox.flush();
  sink.record({ ...interrupted, inputTokens: 9 });
  await outbox.flush();
  assert.equal(posted.get(interrupted.key)?.inputTokens, 7, 'another interrupted report replaces nothing');
  const measured = coordinatorRow('sess-9', 'BULLPEN-7', 100);
  sink.record({ ...measured, runId: 'run-2', attempt: 2, chosenModel: 'claude-opus-5-6' });
  await outbox.flush();
  assert.deepEqual(posted.get(measured.key), measured, 'measured counts and no flags; the first run, attempt and chosen model are kept');
});

test('BULLPEN-219: a volume from before unknown counts keeps its rows; a pending row that measured nothing goes out as unknown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-rows-'));
  const path = join(dir, 'bullpen.db');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE usage_rows (key TEXT PRIMARY KEY, session_id TEXT NOT NULL, ticket_id TEXT, source TEXT NOT NULL, model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL, cache_write_tokens INTEGER NOT NULL,
    estimated_cost_usd REAL NOT NULL, recorded_at TEXT NOT NULL, posted_at TEXT)`);
  const insert = old.prepare('INSERT INTO usage_rows VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  insert.run('a:T-1', 'a', 'T-1', 'coordinator', '', 0, 0, 0, 0, 0, NOW.toISOString(), null);
  insert.run('b:T-1', 'b', 'T-1', 'coordinator', '', 0, 0, 0, 0, 0, NOW.toISOString(), NOW.toISOString());
  insert.run('c:T-1', 'c', 'T-1', 'coordinator', 'claude-opus-5-5', 7, 0, 0, 0, 0.1, NOW.toISOString(), null);
  old.close();
  try {
    const db = openDatabase(path);
    assert.deepEqual(db.prepare('SELECT key, input_tokens, posted_at IS NULL AS pending FROM usage_rows ORDER BY key').all().map((row) => Object.values(row)),
      [['a:T-1', null, 1], ['b:T-1', 0, 0], ['c:T-1', 7, 1]]);
    db.exec('ALTER TABLE usage_rows DROP COLUMN chosen_model');
    db.close();
    assert.equal(openDatabase(path).prepare('SELECT COUNT(chosen_model) + COUNT(*) AS n FROM usage_rows').get()?.['n'], 3, 'BULLPEN-640: opening again only adds the column');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BULLPEN-219: a refused row does not hold up the rest, a backlog drains in one flush, and a failing reporter never fails the caller', async () => {
  const db = openDatabase(':memory:');
  const bench = fakeWorkbench();
  const outbox = createWorkbenchOutbox(quietRetries(db));
  const sink = createUsageRowSink({ db, outbox, poster: bench, now: () => NOW, onError: () => { throw new Error('event log locked'); } });
  bench.down = true;
  bench.refuse.add('sess-0:BULLPEN-7');
  for (let i = 0; i < 120; i += 1) sink.record(coordinatorRow(`sess-${i}`, 'BULLPEN-7', i));
  await outbox.flush();
  bench.down = false;
  await outbox.flush();
  assert.equal(bench.rows.size, 119, 'every row but the refused one, past the first 50-row batch');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_rows WHERE posted_at IS NULL AND refused_at IS NULL').get()?.['n'], 0);
});

test('BULLPEN-219: work with no ticket is one unattributed row per turn, also on a resumed session', async () => {
  const db = openDatabase(':memory:');
  const bench = fakeWorkbench();
  const outbox = createWorkbenchOutbox(quietRetries(db));
  const sink = createUsageRowSink({ db, outbox, poster: bench, now: () => NOW });
  const modelUsage = { 'claude-opus-5-6': { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 30, cacheCreationInputTokens: 40, webSearchRequests: 0, costUSD: 0.25 } };
  let turn = 0;
  const query: QueryFn = () => (async function* (): AsyncGenerator<SDKMessage> {
    turn += 1;
    yield { type: 'result', subtype: 'success', is_error: false, session_id: 'leon-1', uuid: `turn-${turn}`, total_cost_usd: 0.25, modelUsage } as unknown as SDKMessage;
  })();
  const leon = meteredQuery(query, db, new Redactor(), 'leon_chat', sink);
  for (let i = 0; i < 2; i += 1) for await (const message of leon({ prompt: 'hi' })) void message;
  await outbox.flush();
  assert.deepEqual([...bench.rows.values()].map((row) => [row.key, row.ticketId, row.source, row.outputTokens]),
    [['leon-1:unattributed:turn-1', null, 'leon_chat', 20], ['leon-1:unattributed:turn-2', null, 'leon_chat', 20]]);
  assert.deepEqual(usageByTicket(db, NOW, 7), [{
    ticket: 'unattributed', sessions: 1, inputTokens: 20, outputTokens: 40, cacheReadTokens: 60, cacheWriteTokens: 80, estimatedCostUsd: 0.5, unmeasuredRows: 0,
  }]);
  assert.deepEqual(usageBySource(db, NOW, 7), [{ source: 'leon_chat', sessions: 1, estimatedCostUsd: 0.5, unmeasuredRows: 0 }], 'BULLPEN-534');
  assert.deepEqual([...bench.rows.values()][0]?.modelUsage, { 'claude-opus-5-6': { inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 } }, 'per-model detail is kept');
});

test('BULLPEN-386: an unticketed result stores model_usage as null without modelUsage, as the coordinator does, and as JSON with it', async () => {
  const opus = { 'claude-opus-5-5': { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 30, cacheCreationInputTokens: 40, webSearchRequests: 0, costUSD: 0.25 } };
  const cases: Array<[string, typeof opus | undefined, string | null]> = [
    ['no modelUsage', undefined, null],
    ['with modelUsage', opus, JSON.stringify({ 'claude-opus-5-5': { inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 } })],
  ];
  for (const [name, modelUsage, stored] of cases) {
    const db = openDatabase(':memory:');
    const outbox = createWorkbenchOutbox(quietRetries(db));
    const sink = createUsageRowSink({ db, outbox, poster: fakeWorkbench(), now: () => NOW });
    const result = { type: 'result', subtype: 'success', is_error: false, session_id: 'tess-9', uuid: 'turn-1', total_cost_usd: 0.25, modelUsage } as unknown as SDKMessage;
    const metered = meteredQuery(() => (async function* (): AsyncGenerator<SDKMessage> { yield result; })(), db, new Redactor(), 'triage', sink);
    for await (const message of metered({ prompt: 'go' })) void message;
    assert.equal(db.prepare('SELECT model_usage FROM usage_rows').get()?.['model_usage'], stored, name);
  }
});

test('BULLPEN-219: an unticketed SDK call stays visible as unknown, never zero, when its totals are unknown or it ends without a result', async () => {
  const db = openDatabase(':memory:');
  const bench = fakeWorkbench();
  const outbox = createWorkbenchOutbox(quietRetries(db));
  const sink = createUsageRowSink({ db, outbox, poster: bench, now: () => NOW });
  const init = { type: 'system', subtype: 'init', session_id: 'tess-1', uuid: 'init-1' } as unknown as SDKMessage;
  const unknownTurn = { type: 'result', subtype: 'success', is_error: false, session_id: 'leon-2', uuid: 'turn-9', total_cost_usd: undefined, modelUsage: undefined } as unknown as SDKMessage;
  const cases: Array<[string, () => AsyncGenerator<SDKMessage>]> = [
    ['leon-2:unattributed:turn-9', async function* () { yield unknownTurn; }],
    ['tess-1:unattributed:init-1', async function* () { yield init; throw new Error('aborted'); }],
  ];
  for (const [key, messages] of cases) {
    const metered = meteredQuery(() => messages(), db, new Redactor(), 'triage', sink);
    await assert.rejects(async () => { for await (const message of metered({ prompt: 'go' })) void message; throw new Error('done'); });
    await outbox.flush();
    const row = bench.rows.get(key);
    assert.deepEqual([row?.inputTokens, row?.outputTokens, row?.estimatedCostUsd], [null, null, null], key);
  }
  assert.deepEqual([...bench.rows.values()].map((row) => row.flags), [['usage_unknown'], ['interrupted']]);
  assert.equal(usageByTicket(db, NOW, 7)[0]?.unmeasuredRows, 2, 'the Usage tab says how many rows were not measured');
});
