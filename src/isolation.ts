import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { CoordUser } from './config.js';
import { COORD_DIR_MODE, coordHomeFor, reposDirFor, RUNS_DIR_MODE, runsDirFor } from './coordinator/paths.js';
import type { FsOps, PathKind } from './fs-ops.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';

const APP_ACTOR = 'bullpen';
const ROOT_UID = 0;
const ROOT_GID = 0;
const ROOT: CoordUser = { uid: ROOT_UID, gid: ROOT_GID };
/** `${data}` itself: root-owned, traversable (coord must reach repos, coord-home and its run dir) but not listable. */
const DATA_DIR_MODE = 0o711;
const ROOT_ONLY_DIR_MODE = 0o700;
const DB_FILE_MODE = 0o600;
const LEON_CONFIG_DIR_NAME = 'claude-leon';
const DB_FILE_NAMES = ['bullpen.db', 'bullpen.db-wal', 'bullpen.db-shm'];

type ExpectedKind = Extract<PathKind, 'directory' | 'file'>;

interface PathRule {
  path: string;
  kind: ExpectedKind;
  mode: number;
  /** Owner to chown to when isolation is on; undefined = leave the owner alone. */
  owner: CoordUser | undefined;
  /** Create the path (as a directory) when it is missing; otherwise a missing path is skipped. */
  create: boolean;
}

/**
 * The paths root manages at boot. Only top-level entries of `${data}`: root never creates, chmods
 * or chowns anything nested inside a coord-owned tree (coord creates e.g. `coord-home/.claude` itself).
 */
function layoutRules(dataDir: string, coordUser: CoordUser | undefined): PathRule[] {
  const isolated = coordUser !== undefined;
  const rootOwner = isolated ? ROOT : undefined;
  const rules: PathRule[] = [
    { path: dataDir, kind: 'directory', mode: DATA_DIR_MODE, owner: rootOwner, create: true },
    { path: runsDirFor(dataDir), kind: 'directory', mode: RUNS_DIR_MODE, owner: rootOwner, create: true },
    { path: reposDirFor(dataDir), kind: 'directory', mode: COORD_DIR_MODE, owner: coordUser, create: true },
    { path: coordHomeFor(dataDir), kind: 'directory', mode: COORD_DIR_MODE, owner: coordUser, create: true },
    { path: join(dataDir, LEON_CONFIG_DIR_NAME), kind: 'directory', mode: ROOT_ONLY_DIR_MODE, owner: rootOwner, create: false },
  ];
  for (const name of DB_FILE_NAMES) {
    rules.push({ path: join(dataDir, name), kind: 'file', mode: DB_FILE_MODE, owner: rootOwner, create: false });
  }
  return rules;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Applies one rule; returns a problem (never touching the path) when it is a symlink or the wrong type. */
function applyRule(rule: PathRule, fs: FsOps): string | undefined {
  const found = fs.kind(rule.path);
  if (found === 'missing') {
    if (!rule.create) return undefined;
    fs.mkdir(rule.path, rule.mode);
  } else if (found !== rule.kind) {
    return `refused ${rule.path}: it is a ${found}, expected a ${rule.kind}; left untouched`;
  }
  try {
    // chmod/chown go through O_NOFOLLOW descriptors, so a symlink swapped in after the check is refused too.
    fs.chmod(rule.path, rule.mode);
    if (rule.owner !== undefined) fs.chown(rule.path, rule.owner.uid, rule.owner.gid);
    return undefined;
  } catch (error) {
    return `refused ${rule.path}: ${errorMessage(error)}; left untouched`;
  }
}

/**
 * Boot-time data layout (Ruling R16). Always: `${data}` 0711, `run` 0711, `repos` and `coord-home` 0700,
 * existing `claude-leon` 0700 and DB files 0600. With isolation on: `${data}`, `run`, `claude-leon` and the
 * DB files owned by root; `repos` and `coord-home` (top level only) owned by coord. A path that is a symlink
 * or of the wrong type is refused and reported, never followed. Existing repo contents are not chowned
 * recursively (walking a coord-writable tree as root is unsafe); OPERATIONS.md documents the migration.
 * Returns the problems found, for the caller to log.
 */
export function prepareDataDirs(dataDir: string, coordUser: CoordUser | undefined, fs: FsOps): string[] {
  const problems: string[] = [];
  for (const rule of layoutRules(dataDir, coordUser)) {
    const problem = applyRule(rule, fs);
    if (problem !== undefined) problems.push(problem);
  }
  return problems;
}

/** Logs each data-layout problem as an `error` event. */
export function logLayoutProblems(db: DatabaseSync, redactor: Redactor, problems: string[]): void {
  for (const message of problems) {
    appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage: 'data_layout', message } });
  }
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
