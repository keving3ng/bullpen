import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { insertPrWatch } from './coordinator/pr-watch.js';
import { openDatabase } from './store/db.js';
import { readStuckWork } from './stuck-work.js';
import type { StuckWorkDeps } from './stuck-work.js';

const NOW = new Date('2026-12-29T13:00:00Z');
const HOUR_MS = 60 * 60 * 1000;
const COMMIT = 'a'.repeat(40);
const ago = (hours: number): string => new Date(NOW.getTime() - hours * HOUR_MS).toISOString();

function setup(broken: Partial<StuckWorkDeps> = {}) {
  const db = openDatabase(':memory:');
  const deps: StuckWorkDeps = { db, leftoverWorkDirs: () => [], folderTime: () => undefined, ticketStatus: async () => 'blocked', ...broken };
  const found = async (): Promise<Array<[string, string]>> => (await readStuckWork(deps, NOW)).items.map(({ kind, ticket, since }) => [ticket ?? kind, since]);
  return { db, deps, found };
}

function event(db: DatabaseSync, kind: string, hours: number, payload: Record<string, unknown>, ticket: string | null = null): void {
  db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, 'bullpen', ?, 'pour', ?, ?)").run(ago(hours), kind, ticket, JSON.stringify(payload));
}

function release(db: DatabaseSync, id: string, hours: number, state: string): void {
  db.prepare("INSERT INTO self_releases (id, started_at, head, tickets, anchor, state) VALUES (?, ?, ?, '[]', '', ?)").run(id, ago(hours), COMMIT, state);
}

test('BULLPEN-763: watches, put-off reviews, deploy retries and kept folders are stuck only once they are over a day old', async () => {
  const folders: Record<string, number | undefined> = { '/repos/pour--POUR-7': 40, '/repos/pour--POUR-8': 3, '/repos/pour--POUR-9': undefined };
  const { db, deps, found } = setup({
    leftoverWorkDirs: () => Object.keys(folders).map((workDir) => ({ ticket: workDir.split('--')[1] ?? '', workDir })),
    folderTime: (path) => {
      const hours = folders[path];
      return hours === undefined ? undefined : NOW.getTime() - hours * HOUR_MS;
    },
    ticketStatus: async (id) => (id === 'POUR-6' ? 'done' : 'blocked'),
  });
  for (const [ticket, hours] of [['POUR-1', 30], ['POUR-2', 23]] as const) {
    insertPrWatch(db, { run_id: ticket, project: 'pour', ticket, pr_url: 'https://github.com/a/b/pull/1', since: ago(hours) });
  }
  event(db, 'audit', 26, { week: ago(50), status: 'deferred' });
  event(db, 'report', 26, { report: 'weekly-patterns-report', week: ago(49), status: 'deferred' });
  event(db, 'report', 25, { report: 'weekly-patterns-report', week: ago(49), status: 'ok' });
  event(db, 'blocked', 28, { deployRetryCommit: COMMIT }, 'POUR-3');
  event(db, 'blocked', 5, { deployRetryCommit: COMMIT }, 'POUR-4');
  for (const ticket of ['POUR-5', 'POUR-6']) event(db, 'ticket_decision', 27, { source: 'deploy_retry', result: 'intent', commit: COMMIT }, ticket);
  assert.deepEqual(await found(), [['POUR-1', ago(30)], ['review', ago(50)], ['POUR-3', ago(28)], ['POUR-5', ago(27)], ['POUR-7', ago(40)]]);
  const { failures } = await readStuckWork(deps, NOW);
  assert.deepEqual(failures.map(({ source, error }) => [source, String(error)]), [['kept work folders', 'Error: no time could be read for /repos/pour--POUR-9: the folder has no time']], 'BULLPEN-791');
});

test('BULLPEN-791: notices, run reports, preflight results, usage rows, owner messages and ChatGPT results unsent for over a day are counted, but not among what Kevin is shown', async () => {
  const { db, deps } = setup();
  for (const hours of [30, 2]) {
    db.prepare("INSERT INTO notices (ts, kind, sent, held, text, pending_send) VALUES (?, 'brief', 0, 0, 'hi', '{}')").run(ago(hours));
    db.prepare("INSERT INTO run_reports (run_id, agent, ticket, turns, tool_calls, outcome, started_at_ms, seen_at_ms) VALUES (?, 'a', 'POUR-1', 0, 0, 'failed', 0, ?)").run(`run-${hours}`, Date.parse(ago(hours + 1)));
    db.prepare("INSERT INTO usage_rows (key, session_id, source, recorded_at) VALUES (?, 's', 'triage', ?)").run(`row-${hours}`, ago(hours + 2));
    for (const part of ['one', 'two']) db.prepare("INSERT INTO owner_message_parts (ticket, agent, text, at) VALUES (?, 'leon', ?, ?)").run(`POUR-${hours}`, part, ago(hours + 4));
    db.prepare("INSERT INTO chatgpt_results (ticket, outcome, saved_at) VALUES (?, '{}', ?)").run(`POUR-${hours}`, ago(hours + 5));
  }
  db.prepare("INSERT INTO usage_rows (key, session_id, source, recorded_at, posted_at) VALUES ('sent', 's', 'triage', ?, ?)").run(ago(50), ago(49));
  db.prepare("INSERT INTO retry_counts (key, tries, first_failed_at) VALUES ('preflight_results', 3, ?), ('usage_row:row-30', 3, ?)").run(ago(33), ago(33));
  const work = await readStuckWork(deps, NOW);
  assert.deepEqual(work.notShown.map(({ kind, since }) => [kind, since]), [['unsent', ago(30)], ['unsent', ago(31)], ['unsent', ago(33)], ['unsent', ago(32)], ['unsent', ago(34)], ['unsent', ago(35)]]);
  assert.deepEqual([work.items, work.failures], [[], []]);
});

test('BULLPEN-763: a put-off Bullpen update counts from its first deferral until one ships', async () => {
  const { db, found } = setup();
  release(db, 'live', 60, 'succeeded');
  for (const hours of [40, 20, 2]) release(db, `try-${hours}`, hours, 'deferred');
  release(db, 'open', 1, 'preparing');
  assert.deepEqual(await found(), [['release', ago(40)]]);
  db.prepare("INSERT INTO self_deploy_outcomes (id, created_at, state, classification, deployed, asked_kevin) VALUES ('by-hand', ?, 'succeeded', NULL, 1, 0)").run(ago(1));
  assert.deepEqual(await found(), [], 'shipped by hand');
});

test('BULLPEN-763: a source that cannot be read is named and the others are still listed', async () => {
  const fail = (): never => {
    throw new Error('source down');
  };
  const { db, deps } = setup({ leftoverWorkDirs: fail, ticketStatus: async () => fail() });
  insertPrWatch(db, { run_id: 'r1', project: 'pour', ticket: 'POUR-1', pr_url: 'https://github.com/a/b/pull/1', since: ago(30) });
  event(db, 'blocked', 28, { deployRetryCommit: COMMIT }, 'POUR-3');
  const work = await readStuckWork(deps, NOW);
  assert.deepEqual(work.items.map((item) => item.ticket), ['POUR-1']);
  assert.deepEqual(work.failures.map(({ source }) => source), ['deploys waiting for a retry', 'kept work folders']);
});
