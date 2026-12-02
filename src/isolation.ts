import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { CoordUser } from './config.js';
import { COORD_DIR_MODE, coordHomeFor, reposDirFor, RUNS_DIR_MODE, runsDirFor } from './coordinator/paths.js';
import type { FsOps } from './fs-ops.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';

const APP_ACTOR = 'bullpen';
const ROOT_UID = 0;
const ROOT_GID = 0;
/** `${data}` itself: root-owned, traversable (coord must reach repos, coord-home and its run dir) but not listable. */
const DATA_DIR_MODE = 0o711;
const ROOT_ONLY_DIR_MODE = 0o700;
const CLAUDE_CONFIG_DIR_NAME = '.claude';
const LEON_CONFIG_DIR_NAME = 'claude-leon';
const DB_FILE_NAMES = ['bullpen.db', 'bullpen.db-wal', 'bullpen.db-shm'];

function coordDirs(dataDir: string): string[] {
  const coordHome = coordHomeFor(dataDir);
  return [reposDirFor(dataDir), coordHome, join(coordHome, CLAUDE_CONFIG_DIR_NAME)];
}

function createLayout(dataDir: string, fs: FsOps): void {
  fs.mkdir(dataDir, DATA_DIR_MODE);
  fs.mkdir(runsDirFor(dataDir), RUNS_DIR_MODE);
  fs.chmod(runsDirFor(dataDir), RUNS_DIR_MODE);
  for (const dir of coordDirs(dataDir)) {
    fs.mkdir(dir, COORD_DIR_MODE);
    fs.chmod(dir, COORD_DIR_MODE);
  }
}

/** Root-only paths that already exist (db files, Leon's config dir) are reclaimed for root; missing ones are skipped. */
function reclaimRootOnly(dataDir: string, fs: FsOps): void {
  const leonDir = join(dataDir, LEON_CONFIG_DIR_NAME);
  if (fs.exists(leonDir)) {
    fs.chown(leonDir, ROOT_UID, ROOT_GID);
    fs.chmod(leonDir, ROOT_ONLY_DIR_MODE);
  }
  for (const name of DB_FILE_NAMES) {
    const path = join(dataDir, name);
    if (fs.exists(path)) fs.chown(path, ROOT_UID, ROOT_GID);
  }
}

/**
 * Boot-time data layout (Ruling R16). Always creates `run` (0711) and the coord dirs
 * (`repos`, `coord-home`, `coord-home/.claude`, 0700). With isolation on it also makes `${data}`
 * root 0711, `run` root, hands the coord dirs (top level only) to coord, and reclaims root-only paths.
 * Existing repo contents are not chowned recursively: walking a tree coord can write to, as root, is
 * unsafe (hard links); OPERATIONS.md documents the one-time migration chown.
 */
export function prepareDataDirs(dataDir: string, coordUser: CoordUser | undefined, fs: FsOps): void {
  createLayout(dataDir, fs);
  if (coordUser === undefined) return;
  fs.chown(dataDir, ROOT_UID, ROOT_GID);
  fs.chmod(dataDir, DATA_DIR_MODE);
  fs.chown(runsDirFor(dataDir), ROOT_UID, ROOT_GID);
  for (const dir of coordDirs(dataDir)) fs.chown(dir, coordUser.uid, coordUser.gid);
  reclaimRootOnly(dataDir, fs);
}

/** Startup warning: without BULLPEN_COORD_UID/GID, coordinators run as Bullpen's own user (local dev only). */
export function warnIfIsolationDisabled(db: DatabaseSync, redactor: Redactor, coordUser: CoordUser | undefined): void {
  if (coordUser !== undefined) return;
  appendEvent(db, redactor, {
    actor: APP_ACTOR,
    kind: 'isolation_disabled',
    payload: { message: 'BULLPEN_COORD_UID/GID unset: coordinators run as the Bullpen user, without isolation' },
  });
}
