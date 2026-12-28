import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { modelStats } from './model-stats.js';

const NOW = new Date();
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

interface Run {
  ticket: string;
  model: string;
  complexity?: number;
  outcome?: string;
  minutes?: number;
  retried?: boolean;
  running?: boolean;
}

function seedRun(db: DatabaseSync, index: number, run: Run): void {
  const start = new Date(NOW.getTime() - DAY_MS + index * MINUTE_MS);
  const end = run.running === true ? null : new Date(start.getTime() + (run.minutes ?? 10) * MINUTE_MS).toISOString();
  db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome, retry_model) VALUES (?, 'alpha', ?, 0, 'ended', ?, ?, ?, ?)")
    .run(`run-${index}`, run.ticket, start.toISOString(), end, run.outcome ?? 'done', run.retried === true ? 'claude-opus-x' : null);
  const complexity = run.complexity === undefined ? {} : { complexity: run.complexity };
  appendEvent(db, new Redactor(), { actor: 'bullpen', kind: 'model_choice', ticket: run.ticket, payload: { model: run.model, ...complexity } });
}

function seedUsage(db: DatabaseSync, ticket: string, input: number | null, cost: number): void {
  db.prepare("INSERT INTO usage_rows (key, session_id, ticket_id, source, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_cost_usd, recorded_at) VALUES (?, ?, ?, 'coordinator', ?, 10, 999, 5, ?, ?)")
    .run(ticket, ticket, ticket, input, cost, NOW.toISOString());
}

function seeded(runs: Run[]): DatabaseSync {
  const db = openDatabase(':memory:');
  runs.forEach((run, index) => seedRun(db, index, run));
  return db;
}

test('BULLPEN-640: a ticket is credited to its first model, with medians over finished tickets only', () => {
  const db = seeded([
    { ticket: 'ALPHA-1', model: 'sonnet-x', complexity: 2, outcome: 'blocked', minutes: 5 },
    { ticket: 'ALPHA-1', model: 'opus-x', complexity: 2, minutes: 15 },
    { ticket: 'ALPHA-2', model: 'sonnet-x', complexity: 3, minutes: 40, retried: true },
    { ticket: 'ALPHA-3', model: 'sonnet-x', complexity: 1, outcome: 'blocked' },
    { ticket: 'ALPHA-4', model: 'sonnet-x', complexity: 1, minutes: 30 },
    { ticket: 'ALPHA-4', model: 'sonnet-x', complexity: 1, outcome: 'blocked', minutes: 2 },
  ]);
  seedUsage(db, 'ALPHA-1', 100, 1);
  seedUsage(db, 'ALPHA-2', 300, 3);
  seedUsage(db, 'ALPHA-3', 9000, 90);
  seedUsage(db, 'ALPHA-4', null, 7);
  assert.deepEqual(modelStats(db, NOW), {
    days: 14,
    minSample: 20,
    rows: [{
      model: 'sonnet-x',
      size: 'small',
      finished: 3,
      newTokens: { value: 215, n: 2, smallSample: true },
      minutes: { value: 32, n: 3, smallSample: true },
      costUsd: { value: 2, n: 2, smallSample: true },
      finishedShare: { value: 0.75, n: 4, smallSample: true },
      retryShare: { value: 0.67, n: 3, smallSample: true },
    }],
  });
});

test('BULLPEN-640: rows split by model and size, a group of 20 is not small, and empty medians are null', () => {
  const twenty = Array.from({ length: 20 }, (_, index): Run => ({ ticket: `BIG-${index}`, model: 'opus-x', complexity: 6 }));
  const db = seeded([...twenty, { ticket: 'MID-1', model: 'opus-x', complexity: 4, outcome: 'blocked' }, { ticket: 'NONE-1', model: 'opus-x' }]);
  const rows = modelStats(db, NOW).rows;
  assert.deepEqual(rows.map((row) => [row.size, row.finished, row.finishedShare.smallSample]), [['medium', 0, true], ['large', 20, false], ['unrated', 1, true]]);
  assert.deepEqual(rows[0]?.minutes, { value: null, n: 0, smallSample: true });
});

test('BULLPEN-640: tickets still running or first tried before the window are left out', () => {
  const db = seeded([{ ticket: 'LIVE-1', model: 'opus-x', running: true }, { ticket: 'OLD-1', model: 'opus-x' }]);
  db.prepare("UPDATE events SET ts = ? WHERE ticket = 'OLD-1'").run(new Date(NOW.getTime() - 15 * DAY_MS).toISOString());
  seedRun(db, 2, { ticket: 'OLD-1', model: 'opus-x' });
  assert.deepEqual(modelStats(db, NOW).rows, []);
});
