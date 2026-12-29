import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { openDatabase } from './db.js';
import { listRecentRuns } from './runs.js';

test('openDatabase twice on same file is idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-db-'));
  try {
    const path = join(dir, 'bullpen.db');
    const first = openDatabase(path);
    first.close();
    const second = openDatabase(path);
    const tables = second
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((row) => String(row['name']));
    for (const name of ['conversations', 'directives', 'events', 'jobs', 'runs', 'ticket_directive']) {
      assert.ok(tables.includes(name), `missing table ${name}`);
    }
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const HOLD_WRITE_LOCK = `
const { parentPort, workerData } = require('node:worker_threads');
const db = new (require('node:sqlite').DatabaseSync)(workerData);
db.exec('BEGIN IMMEDIATE');
parentPort.postMessage('locked');
setTimeout(() => { db.exec('COMMIT'); db.close(); }, 300);`;

test('BULLPEN-184: a write waits for another connection to let go of the lock instead of failing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-db-'));
  try {
    const path = join(dir, 'bullpen.db');
    const db = openDatabase(path);
    const holder = new Worker(HOLD_WRITE_LOCK, { eval: true, workerData: path });
    const released = once(holder, 'exit');
    await once(holder, 'message');
    db.exec("INSERT INTO conversations (id) VALUES ('c')");
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM conversations').get()?.['total'], 1);
    await released;
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('openDatabase leaves the db and its WAL/SHM files at mode 0600', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-db-'));
  try {
    const path = join(dir, 'bullpen.db');
    const db = openDatabase(path);
    db.exec("INSERT INTO conversations (id) VALUES ('c')");
    for (const file of [path, `${path}-wal`, `${path}-shm`].filter((candidate) => existsSync(candidate))) {
      assert.equal(statSync(file).mode & 0o777, 0o600, file);
    }
    assert.equal(existsSync(`${path}-wal`), true, 'WAL file expected in WAL mode');
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('openDatabase refuses a symlinked db file instead of chmodding its target', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-db-'));
  try {
    const target = join(dir, 'elsewhere.db');
    writeFileSync(target, '', { mode: 0o644 });
    chmodSync(target, 0o644);
    symlinkSync(target, join(dir, 'bullpen.db'));
    assert.throws(() => openDatabase(join(dir, 'bullpen.db')));
    assert.equal(statSync(target).mode & 0o777, 0o644);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const PRE_PROVENANCE_DIRECTIVES = `CREATE TABLE directives (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('direct','standing')),
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
INSERT INTO directives (id, kind, text, created_at, active) VALUES (3, 'direct', 'old rule', '2026-11-01T00:00:00Z', 1);`;

function directiveColumns(db: ReturnType<typeof openDatabase>): string[] {
  return db.prepare('PRAGMA table_info(directives)').all().map((row) => String(row['name']));
}

function withMigratedDb(oldSchema: string, check: (db: DatabaseSync) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-db-'));
  try {
    const path = join(dir, 'bullpen.db');
    const old = new DatabaseSync(path);
    old.exec(oldSchema);
    old.close();
    openDatabase(path).close();
    const db = openDatabase(path);
    check(db);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const PLAN_A_RUNS = `CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  ticket TEXT NOT NULL,
  directive INTEGER NOT NULL,
  status TEXT NOT NULL,
  claim_token TEXT,
  worktree TEXT,
  pid INTEGER,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  outcome TEXT
);
INSERT INTO runs (id, project, ticket, directive, status, started_at) VALUES ('run-a', 'overpour', 'POUR-1', 0, 'done', '2026-11-01T00:00:00Z');`;

test('openDatabase migrates a Plan A db with runs: usage_delta, keg_credential_id, the pacer tables and blog_posts, keeping its runs, idempotently', () => {
  withMigratedDb(PLAN_A_RUNS, (db) => {
    const columnsOf = (table: string): string[] => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row['name']));
    assert.equal(columnsOf('runs').filter((name) => name === 'keg_credential_id').length, 1);
    const row = db.prepare("SELECT status, usage_delta, keg_credential_id FROM runs WHERE id = 'run-a'").get();
    assert.deepEqual([row?.['status'], row?.['usage_delta'], row?.['keg_credential_id']], ['done', null, null]);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r['name']));
    for (const table of ['usage_windows', 'pacer_state', 'notices', 'heartbeat_state']) assert.ok(tables.includes(table), table);
    assert.deepEqual(columnsOf('blog_posts'), [
      'id', 'title', 'slug', 'body', 'body_sha256', 'status', 'doc_id', 'approved_sha256', 'created_at', 'approved_at', 'published_at',
    ]);
    assert.throws(() => db.prepare("INSERT INTO blog_posts (slug, status) VALUES ('x-y-z', 'live')").run());
  });
});

const PLAN_A_DIRECTIVES = `CREATE TABLE directives (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('direct','standing')),
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  source_message_id INTEGER,
  source_text TEXT
);
INSERT INTO directives (id, kind, text, created_at, active, source_message_id, source_text)
  VALUES (4, 'direct', 'ship it', '2026-11-01T00:00:00Z', 1, 12, 'ship it');`;

test('openDatabase adds the directive provenance columns and urgent (default 0) to an old db, keeping its rows, and is idempotent', () => {
  const cases: Array<[string, string[], Record<string, unknown>]> = [
    [PRE_PROVENANCE_DIRECTIVES, ['source_message_id', 'source_text'], { id: 3, text: 'old rule' }],
    [PLAN_A_DIRECTIVES, ['urgent'], { id: 4, text: 'ship it', active: 1, urgent: 0 }],
  ];
  for (const [oldSchema, added, kept] of cases) {
    withMigratedDb(oldSchema, (db) => {
      for (const column of added) assert.equal(directiveColumns(db).filter((name) => name === column).length, 1, column);
      const row = db.prepare(`SELECT ${Object.keys(kept).join(', ')} FROM directives WHERE id = ?`).get(Number(kept['id']));
      assert.deepEqual({ ...row }, kept);
    });
  }
});

test('BULLPEN-725: past runs get the server recorded for them, and stay unknown when none or two were', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-db-'));
  const cases: Array<[string, string | null, Array<string | null>, string]> = [
    ['placed-on-beckwith', 'beckwith', [], 'beckwith'],
    ['claimed-by-jonas', null, ['jonas', 'jonas'], 'jonas'],
    ['claimed-by-beckwith', null, ['beckwith'], 'beckwith'],
    ['nothing-recorded', null, [], 'unknown'],
    ['one-attempt-unrecorded', null, ['jonas', null], 'unknown'],
    ['two-servers', null, ['beckwith', 'jonas'], 'unknown'],
  ];
  try {
    const old = openDatabase(join(dir, 'bullpen.db'));
    for (const [run, target, launchers] of cases) {
      old.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, launcher_target) VALUES (?, 'overpour', 'POUR-1', 0, 'done', 't', 't', ?)").run(run, target);
      launchers.forEach((launcher, index) => {
        const agentRun = launcher === null ? null : `${run}-${index}`;
        if (agentRun !== null) old.prepare("INSERT INTO agent_runs (id, image_digest, launcher_id, queued_at) VALUES (?, 'sha', ?, 't')").run(agentRun, launcher);
        old.prepare("INSERT INTO run_attempts (run_id, attempt, model, started_at, agent_run_id) VALUES (?, ?, 'm', 't', ?)").run(run, index + 1, agentRun);
      });
    }
    old.exec('ALTER TABLE runs DROP COLUMN server');
    old.close();
    const db = openDatabase(join(dir, 'bullpen.db'));
    const servers = new Map(listRecentRuns(db, { limit: cases.length }).map((run) => [run.runId, run.server]));
    for (const [run, , , expected] of cases) assert.equal(servers.get(run), expected, run);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
