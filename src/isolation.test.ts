import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { realFsOps } from './fs-ops.js';
import type { FsOps } from './fs-ops.js';
import { prepareDataDirs, warnIfIsolationDisabled } from './isolation.js';
import { openDatabase } from './store/db.js';
import { listEvents } from './store/events.js';
import { Redactor } from './store/redact.js';

interface Chown {
  path: string;
  uid: number;
  gid: number;
}

function fsRecordingChowns(chowns: Chown[]): FsOps {
  return { ...realFsOps, chown: (path, uid, gid) => chowns.push({ path, uid, gid }) };
}

const mode = (path: string): number => statSync(path).mode & 0o777;

test('with isolation, coord dirs are created and chowned to coord, root-only paths to root', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-iso-'));
  writeFileSync(join(dataDir, 'bullpen.db'), '');
  mkdirSync(join(dataDir, 'claude-leon'), { mode: 0o755 });
  const chowns: Chown[] = [];
  prepareDataDirs(dataDir, { uid: 1001, gid: 1002 }, fsRecordingChowns(chowns));
  const owner = (path: string): Chown | undefined => chowns.find((c) => c.path === path);
  for (const dir of ['repos', 'coord-home', join('coord-home', '.claude')]) {
    assert.deepEqual(owner(join(dataDir, dir)), { path: join(dataDir, dir), uid: 1001, gid: 1002 }, dir);
    assert.equal(mode(join(dataDir, dir)), 0o700, dir);
  }
  for (const path of [dataDir, join(dataDir, 'run'), join(dataDir, 'bullpen.db'), join(dataDir, 'claude-leon')]) {
    assert.deepEqual(owner(path), { path, uid: 0, gid: 0 }, path);
  }
  assert.equal(owner(join(dataDir, 'bullpen.db-wal')), undefined, 'missing files are skipped');
  assert.equal(mode(dataDir), 0o711);
  assert.equal(mode(join(dataDir, 'run')), 0o711);
  assert.equal(mode(join(dataDir, 'claude-leon')), 0o700);
});

test('without isolation, the dirs exist with the same modes and nothing is chowned', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-iso-'));
  const chowns: Chown[] = [];
  prepareDataDirs(dataDir, undefined, fsRecordingChowns(chowns));
  assert.deepEqual(chowns, []);
  assert.equal(mode(join(dataDir, 'run')), 0o711);
  assert.equal(mode(join(dataDir, 'coord-home', '.claude')), 0o700);
});

test('warnIfIsolationDisabled logs one isolation_disabled event only when no coord user is configured', () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  warnIfIsolationDisabled(db, redactor, { uid: 1001, gid: 1001 });
  assert.deepEqual(listEvents(db, 0, 10), []);
  warnIfIsolationDisabled(db, redactor, undefined);
  const events = listEvents(db, 0, 10);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.kind, 'isolation_disabled');
  assert.equal(events[0]?.actor, 'bullpen');
});
