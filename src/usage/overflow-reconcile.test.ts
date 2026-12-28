import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { overflowSpentThisMonth } from './overflow.js';
import { reconcileUnreportedOverflowCharges } from './overflow-reconcile.js';

const RUN_ID = '3cf9f065-87b0-4481-8618-58a06a560762';
const NOW = new Date('2026-12-14T12:00:00Z');
const FIXTURE = new URL('../../test/fixtures/stream-overflow-interrupted-usage.jsonl', import.meta.url);

function seed(): { db: ReturnType<typeof openDatabase>; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'reconcile-'));
  const db = openDatabase(':memory:');
  db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, cost_complete) VALUES (?, 'p', 'T-1', 0, 'interrupted', '2026-12-12T07:30:54Z', '2026-12-12T07:34:02Z', 0)").run(RUN_ID);
  const log = db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'bullpen', 'overflow_run', ?)");
  log.run('2026-12-12T07:30:54Z', JSON.stringify({ runId: RUN_ID, provider: 'anthropic', costUsd: 10, reserved: true }));
  log.run('2026-12-12T07:34:02Z', JSON.stringify({ runId: RUN_ID, provider: 'anthropic', costUsd: 10 }));
  writeFileSync(join(dir, `${RUN_ID}.jsonl`), readFileSync(FIXTURE));
  return { db, dir };
}

test('BULLPEN-172: a run charged its whole $10 grant is re-priced from its transcript, once', () => {
  const { db, dir } = seed();
  assert.equal(overflowSpentThisMonth(db, NOW, 'UTC', 'anthropic', { resetDay: 1 }), 10);
  assert.equal(reconcileUnreportedOverflowCharges(db, new Redactor(), dir, NOW), 1);
  assert.equal(Number(overflowSpentThisMonth(db, NOW, 'UTC', 'anthropic', { resetDay: 1 }).toFixed(4)), 0.6521);
  assert.equal(reconcileUnreportedOverflowCharges(db, new Redactor(), dir, NOW), 0, 'a second pass changes nothing');
});
