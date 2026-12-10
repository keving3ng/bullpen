import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from './db.js';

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

test('openDatabase adds directive provenance columns to an existing db, keeps its rows, and is idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-db-'));
  try {
    const path = join(dir, 'bullpen.db');
    const old = new DatabaseSync(path);
    old.exec(PRE_PROVENANCE_DIRECTIVES);
    old.close();
    const db = openDatabase(path);
    assert.ok(directiveColumns(db).includes('source_message_id'));
    assert.ok(directiveColumns(db).includes('source_text'));
    assert.equal(db.prepare('SELECT text FROM directives WHERE id = 3').get()?.['text'], 'old rule');
    db.close();
    const again = openDatabase(path);
    assert.equal(directiveColumns(again).filter((name) => name === 'source_message_id').length, 1);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a fresh db has the directive provenance columns', () => {
  const db = openDatabase(':memory:');
  assert.ok(directiveColumns(db).includes('source_message_id'));
  assert.ok(directiveColumns(db).includes('source_text'));
});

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

test('openDatabase adds runs.usage_delta and the pacer tables to a Plan A db, keeping its runs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-db-'));
  try {
    const path = join(dir, 'bullpen.db');
    const old = new DatabaseSync(path);
    old.exec(PLAN_A_RUNS);
    old.close();
    const db = openDatabase(path);
    const runColumns = db.prepare('PRAGMA table_info(runs)').all().map((row) => String(row['name']));
    assert.ok(runColumns.includes('usage_delta'));
    const row = db.prepare("SELECT status, usage_delta FROM runs WHERE id = 'run-a'").get();
    assert.equal(row?.['status'], 'done');
    assert.equal(row?.['usage_delta'], null);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r['name']));
    assert.ok(tables.includes('usage_windows'));
    assert.ok(tables.includes('pacer_state'));
    assert.ok(tables.includes('notices'));
    assert.ok(tables.includes('heartbeat_state'));
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('openDatabase adds runs.keg_credential_id (NULL) to an existing db, keeping its runs, and is idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-db-'));
  try {
    const path = join(dir, 'bullpen.db');
    const old = new DatabaseSync(path);
    old.exec(PLAN_A_RUNS);
    old.close();
    openDatabase(path).close();
    const db = openDatabase(path);
    const runColumns = db.prepare('PRAGMA table_info(runs)').all().map((row) => String(row['name']));
    assert.equal(runColumns.filter((name) => name === 'keg_credential_id').length, 1);
    const row = db.prepare("SELECT status, keg_credential_id FROM runs WHERE id = 'run-a'").get();
    assert.equal(row?.['status'], 'done');
    assert.equal(row?.['keg_credential_id'], null);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test('openDatabase adds directives.urgent (default 0) to a Plan A db, keeping its directives, and is idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-db-'));
  try {
    const path = join(dir, 'bullpen.db');
    const old = new DatabaseSync(path);
    old.exec(PLAN_A_DIRECTIVES);
    old.close();
    const db = openDatabase(path);
    const row = db.prepare('SELECT text, active, urgent FROM directives WHERE id = 4').get();
    assert.equal(row?.['text'], 'ship it');
    assert.equal(row?.['active'], 1);
    assert.equal(row?.['urgent'], 0);
    db.close();
    const again = openDatabase(path);
    assert.equal(directiveColumns(again).filter((name) => name === 'urgent').length, 1);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('openDatabase adds blog_posts to a Plan A db, keeping its runs, with the status check', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-db-'));
  try {
    const path = join(dir, 'bullpen.db');
    const old = new DatabaseSync(path);
    old.exec(PLAN_A_RUNS);
    old.close();
    const db = openDatabase(path);
    const columns = db.prepare('PRAGMA table_info(blog_posts)').all().map((row) => String(row['name']));
    assert.deepEqual(columns, [
      'id', 'title', 'slug', 'body', 'body_sha256', 'status', 'doc_id', 'approved_sha256', 'created_at', 'approved_at', 'published_at',
    ]);
    assert.equal(db.prepare("SELECT status FROM runs WHERE id = 'run-a'").get()?.['status'], 'done');
    assert.throws(() => db.prepare("INSERT INTO blog_posts (slug, status) VALUES ('x-y-z', 'live')").run());
    db.prepare("INSERT INTO blog_posts (slug, status) VALUES ('x-y-z', 'draft')").run();
    assert.throws(() => db.prepare("INSERT INTO blog_posts (slug, status) VALUES ('x-y-z', 'draft')").run());
    db.close();
    const again = openDatabase(path);
    assert.equal(again.prepare('SELECT COUNT(*) AS n FROM blog_posts').get()?.['n'], 1);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
