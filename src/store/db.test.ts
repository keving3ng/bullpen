import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
    for (const file of [path, `${path}-wal`, `${path}-shm`]) {
      if (!existsSync(file)) continue;
      assert.equal(statSync(file).mode & 0o777, 0o600, file);
    }
    assert.equal(existsSync(`${path}-wal`), true, 'WAL file expected in WAL mode');
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
