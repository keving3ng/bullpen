import type { Sandbox } from '../config.js';
import { join } from 'node:path';
import type { CoordExec, CoordExecResult } from '../coordinator/coord-exec.js';
import type { FsOps } from '../fs-ops.js';

export const MEMORY_ROOT_MODE = 0o711;
export const LEON_AREA_MODE = 0o700;
export const PROJECTS_DIR_MODE = 0o711;
export const COORD_AREA_MODE = 0o700;
export const SHARED_GROUP_AREA_MODE = 0o2770;
export const LEON_FILE_MODE = 0o600;

export const MAX_AREA_BYTES = 2 * 1024 * 1024;
export const MAX_FILE_BYTES = 64 * 1024;
export const MAX_FILES = 200;
export const MAX_WRITE_BYTES = 16 * 1024;
export const READ_LIMIT_BYTES = 65536;
export const MEMORY_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}\.md$/;
const PROJECT_DIR_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const MEMORY_DIR_NAME = 'memory';
const LEON_AREA_NAME = 'leon';
const PROJECTS_DIR_NAME = 'projects';
const SHARED_AREA_NAME = 'shared';
const GUARDED_PROJECTS_DIR_NAME = 'guarded-projects';
const GUARDED_SHARED_AREA_NAME = 'guarded-shared';
const REMOVE_BATCH_SIZE = 100;
const ROOT_DIR = '/';

export interface MemoryAccess {
  dataDir: string;
  fs: FsOps;
  exec: CoordExec;
  guardedExec?: CoordExec;
  prototypeExec?: CoordExec;
}

export type AreaEntryKind = 'directory' | 'file' | 'symlink' | 'other';

export interface AreaEntry {
  name: string;
  kind: AreaEntryKind;
  bytes: number;
  mtimeMs: number;
  readable?: boolean;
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

export function projectAreaFor(dataDir: string, project: string): string {
  if (!isMemoryProjectName(project)) throw new Error(`project name ${JSON.stringify(project)} cannot name a memory area`);
  return join(projectsMemoryDirFor(dataDir), project);
}

export function sharedAreaFor(dataDir: string): string {
  return join(memoryDirFor(dataDir), SHARED_AREA_NAME);
}

export function guardedProjectsMemoryDirFor(dataDir: string): string {
  return join(memoryDirFor(dataDir), GUARDED_PROJECTS_DIR_NAME);
}

export function guardedProjectAreaFor(dataDir: string, project: string): string {
  if (!isMemoryProjectName(project)) throw new Error(`project name ${JSON.stringify(project)} cannot name a memory area`);
  return join(guardedProjectsMemoryDirFor(dataDir), project);
}

export function guardedSharedAreaFor(dataDir: string): string {
  return join(memoryDirFor(dataDir), GUARDED_SHARED_AREA_NAME);
}

export function prototypeProjectsMemoryDirFor(dataDir: string): string {
  return join(memoryDirFor(dataDir), 'proto-projects');
}

export function prototypeProjectAreaFor(dataDir: string, project: string): string {
  if (!isMemoryProjectName(project)) throw new Error(`project name ${JSON.stringify(project)} cannot name a memory area`);
  return join(prototypeProjectsMemoryDirFor(dataDir), project);
}

export function prototypeSharedAreaFor(dataDir: string): string {
  return join(memoryDirFor(dataDir), 'proto-shared');
}

export function projectAreaOf(dataDir: string, project: string, sandbox: Sandbox): string {
  if (sandbox === 'guarded') return guardedProjectAreaFor(dataDir, project);
  return sandbox === 'prototype' ? prototypeProjectAreaFor(dataDir, project) : projectAreaFor(dataDir, project);
}

export function sharedAreaOf(dataDir: string, sandbox: Sandbox): string {
  if (sandbox === 'guarded') return guardedSharedAreaFor(dataDir);
  return sandbox === 'prototype' ? prototypeSharedAreaFor(dataDir) : sharedAreaFor(dataDir);
}

const LIST_SCRIPT = `
const { accessSync, constants, readdirSync, lstatSync } = require('node:fs');
const { join } = require('node:path');
const dir = process.argv[1];
const entries = [];
for (const name of readdirSync(dir)) {
  let stats;
  try { stats = lstatSync(join(dir, name)); } catch { continue; }
  const kind = stats.isSymbolicLink() ? 'symlink' : stats.isDirectory() ? 'directory' : stats.isFile() ? 'file' : 'other';
  let readable = true;
  if (kind === 'file') try { accessSync(join(dir, name), constants.R_OK); } catch (error) { if (error.code !== 'EACCES') continue; readable = false; }
  entries.push({ name, kind, bytes: stats.size, mtimeMs: stats.mtimeMs, readable });
}
process.stdout.write(JSON.stringify(entries));
`;

export function listAreaCommand(dir: string): string[] {
  return [process.execPath, '-e', LIST_SCRIPT, dir];
}

export function readMemoryCommand(path: string): string[] {
  return ['head', '-c', String(READ_LIMIT_BYTES), '--', path];
}

export function removeEntriesCommand(paths: readonly string[]): string[] {
  return ['rm', '-rf', '--', ...paths];
}

const ENTRY_KINDS: readonly string[] = ['directory', 'file', 'symlink', 'other'];

function isAreaEntryKind(value: unknown): value is AreaEntryKind {
  return typeof value === 'string' && ENTRY_KINDS.includes(value);
}

function toAreaEntry(value: unknown): AreaEntry {
  if (typeof value !== 'object' || value === null) throw new Error('area listing entry is not an object');
  const { name, kind, bytes, mtimeMs, readable } = value as Record<string, unknown>;
  if (typeof name !== 'string' || !isAreaEntryKind(kind) || typeof bytes !== 'number' || typeof mtimeMs !== 'number') {
    throw new Error('area listing entry has the wrong shape');
  }
  return readable === false ? { name, kind, bytes, mtimeMs, readable } : { name, kind, bytes, mtimeMs };
}

export function parseAreaListing(stdout: string): AreaEntry[] {
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) throw new Error('area listing is not an array');
  return parsed.map(toAreaEntry);
}

function commandFailure(what: string, result: CoordExecResult): Error {
  const reason = result.spawnError ?? (result.stderr.trim() || `exit ${result.code}`);
  return new Error(`${what} failed: ${reason}`);
}

export async function listArea(exec: CoordExec, dir: string): Promise<AreaEntry[]> {
  const result = await exec(listAreaCommand(dir), ROOT_DIR);
  if (result.code !== 0) throw commandFailure(`listing ${dir}`, result);
  return parseAreaListing(result.stdout);
}

export async function readCoordMemory(exec: CoordExec, path: string): Promise<string> {
  const result = await exec(readMemoryCommand(path), ROOT_DIR);
  if (result.code !== 0) throw commandFailure(`reading ${path}`, result);
  return result.stdout;
}

export function isKeepableEntry(entry: { name: string; kind: string; bytes: number }): boolean {
  return entry.kind === 'file' && isMemoryName(entry.name) && entry.bytes <= MAX_FILE_BYTES;
}

function oldestFirst(a: AreaEntry, b: AreaEntry): number {
  if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
  return a.name < b.name ? -1 : 1;
}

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
