import { DatabaseSync } from 'node:sqlite';
import { realFsOps } from '../fs-ops.js';

const MEMORY_DB = ':memory:';
/** Root-only: coordinators (uid coord) must not read or write Bullpen's database. */
const DB_FILE_MODE = 0o600;
const DB_SIDE_FILE_SUFFIXES = ['', '-wal', '-shm'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,
  project TEXT,
  ticket TEXT,
  directive INTEGER,
  payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  sdk_session_id TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS directives (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('direct','standing')),
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS ticket_directive (
  ticket TEXT PRIMARY KEY,
  directive INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  schedule TEXT NOT NULL,
  prompt TEXT NOT NULL,
  delivery TEXT,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS runs (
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
`;

/**
 * chmod 0600 the db file and any WAL/SHM file (SQLite gives side files the main file's mode when it
 * creates them). Never follows a symlink: a symlinked db file makes this throw (startup fails closed).
 */
function restrictDbFiles(path: string): void {
  for (const suffix of DB_SIDE_FILE_SUFFIXES) {
    const file = `${path}${suffix}`;
    if (realFsOps.kind(file) !== 'missing') realFsOps.chmod(file, DB_FILE_MODE);
  }
}

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  if (path !== MEMORY_DB) restrictDbFiles(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(SCHEMA);
  if (path !== MEMORY_DB) restrictDbFiles(path);
  return db;
}
