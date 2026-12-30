import { chownSync, closeSync, constants, existsSync, fstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CoordUser } from '../../config.js';
import { isKeepableEntry, listArea, MAX_AREA_BYTES, MAX_FILE_BYTES, MAX_FILES, readCoordMemory } from '../../memory/areas.js';
import type { CoordExec } from '../coord-exec.js';
import type { GitRunner } from '../worktree.js';
import { MAX_BUNDLE_BYTES, NOTE_AREAS, WORK_REF } from './files.js';
import type { Files, Note, Workspace } from './files.js';

const MAIN_REF = 'origin/main';
const BUNDLE_NAME = 'work.bundle';
const BUNDLE_FILE_MODE = 0o600;
const SAFE_GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
const WRITE_SCRIPT = [
  "const { readFileSync, renameSync, writeFileSync } = require('node:fs');",
  'const [path] = process.argv.slice(1);',
  "const temporary = `${path}.${process.pid}`;",
  "writeFileSync(temporary, readFileSync(0), { flag: 'wx', mode: 0o600 });",
  'renameSync(temporary, path);',
].join('\n');

export interface ContainerCheckout {
  repo: string;
  worktreeDir: string;
  resultFile: string;
  noteDirs: Record<(typeof NOTE_AREAS)[number], string>;
  git: GitRunner;
  exec: CoordExec;
  user: CoordUser | undefined;
  withRepoLock: <T>(operation: () => Promise<T>) => Promise<T>;
}

export type CommitCheckout = Pick<ContainerCheckout, 'worktreeDir' | 'git' | 'user' | 'withRepoLock'>;

async function gitIn(checkout: CommitCheckout, args: readonly string[]): Promise<string> {
  const { code, stdout, stderr } = await checkout.git([...SAFE_GIT, ...args], checkout.worktreeDir);
  if (code !== 0) throw new Error(`git ${args[0] ?? ''} failed (exit ${code}): ${stderr.trim()}`);
  return stdout.trim();
}

async function readArea(checkout: ContainerCheckout, area: Note['area']): Promise<Note[]> {
  const dir = checkout.noteDirs[area];
  if (!existsSync(dir)) return [];
  const notes: Note[] = [];
  let total = 0;
  for (const entry of (await listArea(checkout.exec, dir)).filter((found) => isKeepableEntry(found) && found.readable !== false).slice(0, MAX_FILES)) {
    const text = await readCoordMemory(checkout.exec, join(dir, entry.name));
    const bytes = Buffer.byteLength(text);
    if (bytes > MAX_FILE_BYTES || total + bytes > MAX_AREA_BYTES) continue;
    total += bytes;
    notes.push({ area, name: entry.name, text });
  }
  return notes;
}

async function inBundleDir<T>(use: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-bundle-'));
  try {
    return await use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function handToCoord(checkout: CommitCheckout, path: string): void {
  if (checkout.user !== undefined) chownSync(path, checkout.user.uid, checkout.user.gid);
}

function readBundle(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > MAX_BUNDLE_BYTES) throw new Error('the unpushed commits are too large to send to a container');
    return readFileSync(fd).toString('base64');
  } finally {
    closeSync(fd);
  }
}

async function bundleSince(checkout: ContainerCheckout, base: string): Promise<string> {
  return inBundleDir(async (dir) => {
    handToCoord(checkout, dir);
    const path = join(dir, BUNDLE_NAME);
    return checkout.withRepoLock(async () => {
      await gitIn(checkout, ['update-ref', WORK_REF, 'HEAD']);
      try {
        await gitIn(checkout, ['bundle', 'create', '--quiet', path, `${base}..${WORK_REF}`]);
      } finally {
        await gitIn(checkout, ['update-ref', '-d', WORK_REF]);
      }
      return readBundle(path);
    });
  });
}

export async function buildWorkspace(checkout: ContainerCheckout): Promise<Workspace> {
  const notes: Note[] = [];
  for (const area of NOTE_AREAS) notes.push(...(await readArea(checkout, area)));
  const base = await gitIn(checkout, ['merge-base', MAIN_REF, 'HEAD']);
  const unpushed = await gitIn(checkout, ['rev-list', '--count', `${base}..HEAD`]);
  const bundle = unpushed === '0' ? {} : { bundle: await bundleSince(checkout, base) };
  return { repo: checkout.repo, baseRef: base, notes, ...bundle };
}

async function writeAsCoord(checkout: ContainerCheckout, path: string, text: string): Promise<void> {
  const { code, stderr } = await checkout.exec([process.execPath, '-e', WRITE_SCRIPT, path], '/', text);
  if (code !== 0) throw new Error(`writing ${path} failed (exit ${code}): ${stderr.trim()}`);
}

export async function applyBundle(checkout: CommitCheckout, bundle: string): Promise<void> {
  await inBundleDir(async (dir) => {
    const path = join(dir, BUNDLE_NAME);
    writeFileSync(path, Buffer.from(bundle, 'base64'), { flag: 'wx', mode: BUNDLE_FILE_MODE });
    handToCoord(checkout, path);
    handToCoord(checkout, dir);
    await checkout.withRepoLock(async () => {
      await gitIn(checkout, ['fetch', '--quiet', '--no-tags', path, WORK_REF]);
      await gitIn(checkout, ['reset', '--quiet', '--hard', 'FETCH_HEAD']);
    });
  });
}

function isChanged(sent: Workspace, note: Note): boolean {
  return !(sent.notes ?? []).some((old) => old.area === note.area && old.name === note.name && old.text === note.text);
}

export async function applyFiles(checkout: ContainerCheckout, sent: Workspace, files: Files): Promise<string[]> {
  const problems = [...(files.problems ?? [])];
  if (files.bundle !== undefined) await applyBundle(checkout, files.bundle);
  if (files.result !== undefined) await writeAsCoord(checkout, checkout.resultFile, files.result);
  for (const note of (files.notes ?? []).filter((entry) => isChanged(sent, entry))) {
    const dir = checkout.noteDirs[note.area];
    if (existsSync(dir)) await writeAsCoord(checkout, join(dir, note.name), note.text);
    else problems.push(`the ${note.area} memory folder is missing, so the note ${note.name} was not saved`);
  }
  return problems;
}
