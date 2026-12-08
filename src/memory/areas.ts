import type { Sandbox } from '../config.js';
import { join } from 'node:path';
import type { CoordExec, CoordExecResult } from '../coordinator/coord-exec.js';
import type { FsOps } from '../fs-ops.js';

/**
 * Persistent memory areas under `${data}/memory` (Task B13). Memory is notes left by Leon and coordinators
 * for later runs: untrusted, never instructions or authority. Coord-owned areas are only ever listed,
 * read and pruned by commands run as coord; root never reads inside them.
 */

/** `${data}/memory`: root-owned, traversable by coord, not listable. */
export const MEMORY_ROOT_MODE = 0o711;
/** `memory/leon`: Leon's own notes, root-only. */
export const LEON_AREA_MODE = 0o700;
/** `memory/projects`: root-owned, traversable by coord, not listable. */
export const PROJECTS_DIR_MODE = 0o711;
/** `memory/projects/<p>` and `memory/shared`: owned by coord, private to it. */
export const COORD_AREA_MODE = 0o700;
/** Files Leon writes into his own area. */
export const LEON_FILE_MODE = 0o600;

export const MAX_AREA_BYTES = 2 * 1024 * 1024;
export const MAX_FILE_BYTES = 64 * 1024;
export const MAX_FILES = 200;
/** The most memory_write accepts in one call. */
export const MAX_WRITE_BYTES = 16 * 1024;
/** The most memory_read returns (`head -c 65536 --`). */
export const READ_LIMIT_BYTES = 65536;
/** Memory file names: flat, lowercase, `.md`. Anything else in an area is ignored and pruned. */
export const MEMORY_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}\.md$/;
/** A project name usable as a directory name: no slash, and the first character rules out `.` and `..`. */
const PROJECT_DIR_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const MEMORY_DIR_NAME = 'memory';
const LEON_AREA_NAME = 'leon';
const PROJECTS_DIR_NAME = 'projects';
const SHARED_AREA_NAME = 'shared';
const GUARDED_PROJECTS_DIR_NAME = 'guarded-projects';
const GUARDED_SHARED_AREA_NAME = 'guarded-shared';
/** Paths per removal command, so a flooded area cannot exceed the argument-list limit. */
const REMOVE_BATCH_SIZE = 100;
/** Commands run as coord from here, never from a coord-writable cwd. */
const ROOT_DIR = '/';

/** What the memory tools need: root's no-follow fs ops (leon area) and coordExec (coord areas). */
export interface MemoryAccess {
  dataDir: string;
  fs: FsOps;
  exec: CoordExec;
  /** BULLPEN-62: commands as the guarded user, for denied_paths projects' areas. Absent: those areas are unreadable. */
  guardedExec?: CoordExec;
  prototypeExec?: CoordExec;
}

export type AreaEntryKind = 'directory' | 'file' | 'symlink' | 'other';

/** One entry of an area as lstat sees it (a symlink is never followed). */
export interface AreaEntry {
  name: string;
  kind: AreaEntryKind;
  bytes: number;
  mtimeMs: number;
}

export function isMemoryName(name: string): boolean {
  return MEMORY_NAME_PATTERN.test(name);
}

export function isMemoryProjectName(project: string): boolean {
  return PROJECT_DIR_NAME_PATTERN.test(project);
}

export function memoryDirFor(dataDir: string): string {
  return join(dataDir, MEMORY_DIR_NAME);
}

export function leonAreaFor(dataDir: string): string {
  return join(memoryDirFor(dataDir), LEON_AREA_NAME);
}

export function projectsMemoryDirFor(dataDir: string): string {
  return join(memoryDirFor(dataDir), PROJECTS_DIR_NAME);
}

/** Throws on a project name that is not a safe directory name. */
export function projectAreaFor(dataDir: string, project: string): string {
  if (!isMemoryProjectName(project)) throw new Error(`project name ${JSON.stringify(project)} cannot name a memory area`);
  return join(projectsMemoryDirFor(dataDir), project);
}

export function sharedAreaFor(dataDir: string): string {
  return join(memoryDirFor(dataDir), SHARED_AREA_NAME);
}

/** `memory/guarded-projects` (BULLPEN-62): root-owned, traversable, not listable; holds the guarded projects' areas. */
export function guardedProjectsMemoryDirFor(dataDir: string): string {
  return join(memoryDirFor(dataDir), GUARDED_PROJECTS_DIR_NAME);
}

/** `memory/guarded-projects/<p>`: a denied_paths project's own area, owned by the guarded user. Throws on an unsafe name. */
export function guardedProjectAreaFor(dataDir: string, project: string): string {
  if (!isMemoryProjectName(project)) throw new Error(`project name ${JSON.stringify(project)} cannot name a memory area`);
  return join(guardedProjectsMemoryDirFor(dataDir), project);
}

/** `memory/guarded-shared`: the shared area of guarded coordinators, owned by the guarded user (never the normal shared area). */
export function guardedSharedAreaFor(dataDir: string): string {
  return join(memoryDirFor(dataDir), GUARDED_SHARED_AREA_NAME);
}

/** `memory/proto-projects`: root-owned, traversable, not listable; holds the prototypes' areas. */
export function prototypeProjectsMemoryDirFor(dataDir: string): string {
  return join(memoryDirFor(dataDir), 'proto-projects');
}

/** `memory/proto-projects/<p>`: one prototype's area, owned by the prototype user. Throws on an unsafe name. */
export function prototypeProjectAreaFor(dataDir: string, project: string): string {
  if (!isMemoryProjectName(project)) throw new Error(`project name ${JSON.stringify(project)} cannot name a memory area`);
  return join(prototypeProjectsMemoryDirFor(dataDir), project);
}

/** `memory/proto-shared`: the shared area of prototype coordinators (never the normal shared area). */
export function prototypeSharedAreaFor(dataDir: string): string {
  return join(memoryDirFor(dataDir), 'proto-shared');
}

/** A project's memory area, by sandbox. */
export function projectAreaOf(dataDir: string, project: string, sandbox: Sandbox): string {
  if (sandbox === 'guarded') return guardedProjectAreaFor(dataDir, project);
  return sandbox === 'prototype' ? prototypeProjectAreaFor(dataDir, project) : projectAreaFor(dataDir, project);
}

/** The shared area a coordinator gets, by sandbox. */
export function sharedAreaOf(dataDir: string, sandbox: Sandbox): string {
  if (sandbox === 'guarded') return guardedSharedAreaFor(dataDir);
  return sandbox === 'prototype' ? prototypeSharedAreaFor(dataDir) : sharedAreaFor(dataDir);
}

/**
 * Lists one directory with readdir + lstat and prints JSON. Run as coord (`node -e`), so root never
 * reads inside a coord tree. An entry that vanishes between readdir and lstat is skipped.
 */
const LIST_SCRIPT = `
const { readdirSync, lstatSync } = require('node:fs');
const { join } = require('node:path');
const dir = process.argv[1];
const entries = [];
for (const name of readdirSync(dir)) {
  let stats;
  try { stats = lstatSync(join(dir, name)); } catch { continue; }
  const kind = stats.isSymbolicLink() ? 'symlink' : stats.isDirectory() ? 'directory' : stats.isFile() ? 'file' : 'other';
  entries.push({ name, kind, bytes: stats.size, mtimeMs: stats.mtimeMs });
}
process.stdout.write(JSON.stringify(entries));
`;

/** The argv that lists `dir` as coord. */
export function listAreaCommand(dir: string): string[] {
  return [process.execPath, '-e', LIST_SCRIPT, dir];
}

/** The argv that reads at most READ_LIMIT_BYTES of a memory file as coord. */
export function readMemoryCommand(path: string): string[] {
  return ['head', '-c', String(READ_LIMIT_BYTES), '--', path];
}

/** The argv that removes area entries (files or stray subdirectories) as coord. */
export function removeEntriesCommand(paths: readonly string[]): string[] {
  return ['rm', '-rf', '--', ...paths];
}

const ENTRY_KINDS: readonly string[] = ['directory', 'file', 'symlink', 'other'];

function isAreaEntryKind(value: unknown): value is AreaEntryKind {
  return typeof value === 'string' && ENTRY_KINDS.includes(value);
}

function toAreaEntry(value: unknown): AreaEntry {
  if (typeof value !== 'object' || value === null) throw new Error('area listing entry is not an object');
  const { name, kind, bytes, mtimeMs } = value as Record<string, unknown>;
  if (typeof name !== 'string' || !isAreaEntryKind(kind) || typeof bytes !== 'number' || typeof mtimeMs !== 'number') {
    throw new Error('area listing entry has the wrong shape');
  }
  return { name, kind, bytes, mtimeMs };
}

/** Parses the listing printed by LIST_SCRIPT. Throws on anything else. */
export function parseAreaListing(stdout: string): AreaEntry[] {
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) throw new Error('area listing is not an array');
  return parsed.map(toAreaEntry);
}

function commandFailure(what: string, result: CoordExecResult): Error {
  const reason = result.spawnError ?? (result.stderr.trim() || `exit ${result.code}`);
  return new Error(`${what} failed: ${reason}`);
}

/** Lists a coord-owned area as coord. Throws when the listing cannot be run or parsed. */
export async function listArea(exec: CoordExec, dir: string): Promise<AreaEntry[]> {
  const result = await exec(listAreaCommand(dir), ROOT_DIR);
  if (result.code !== 0) throw commandFailure(`listing ${dir}`, result);
  return parseAreaListing(result.stdout);
}

/** Reads one memory file of a coord-owned area as coord (at most READ_LIMIT_BYTES). */
export async function readCoordMemory(exec: CoordExec, path: string): Promise<string> {
  const result = await exec(readMemoryCommand(path), ROOT_DIR);
  if (result.code !== 0) throw commandFailure(`reading ${path}`, result);
  return result.stdout;
}

/** A file that may stay in an area: a regular file with a valid name, at most MAX_FILE_BYTES. */
export function isKeepableEntry(entry: { name: string; kind: string; bytes: number }): boolean {
  return entry.kind === 'file' && isMemoryName(entry.name) && entry.bytes <= MAX_FILE_BYTES;
}

function oldestFirst(a: AreaEntry, b: AreaEntry): number {
  if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
  return a.name < b.name ? -1 : 1;
}

/**
 * The names to remove from an area: every entry that may not stay (subdirectories, symlinks, other
 * non-regular entries, bad names, files over MAX_FILE_BYTES), then the oldest valid files until the
 * rest fit in MAX_FILES files and MAX_AREA_BYTES.
 */
export function planPrune(entries: readonly AreaEntry[]): string[] {
  const removals = entries.filter((entry) => !isKeepableEntry(entry)).map((entry) => entry.name);
  const kept = entries.filter(isKeepableEntry).sort(oldestFirst);
  let count = kept.length;
  let bytes = kept.reduce((total, entry) => total + entry.bytes, 0);
  for (const entry of kept) {
    if (count <= MAX_FILES && bytes <= MAX_AREA_BYTES) break;
    removals.push(entry.name);
    count -= 1;
    bytes -= entry.bytes;
  }
  return removals;
}

function batches<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < items.length; start += size) result.push(items.slice(start, start + size));
  return result;
}

/**
 * Enforces an area's quotas as coord (at each run end): lists it, then removes what planPrune picks
 * with a removal run as coord. The caller logs `memory_pruned`. Throws when listing or removal fails.
 */
export async function pruneArea(exec: CoordExec, dir: string): Promise<{ removed: number }> {
  const names = planPrune(await listArea(exec, dir));
  let removed = 0;
  for (const batch of batches(names, REMOVE_BATCH_SIZE)) {
    const result = await exec(removeEntriesCommand(batch.map((name) => join(dir, name))), ROOT_DIR);
    if (result.code !== 0) throw commandFailure(`pruning ${dir}`, result);
    removed += batch.length;
  }
  return { removed };
}
