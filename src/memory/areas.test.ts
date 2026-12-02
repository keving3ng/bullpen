import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCoordExec } from '../coordinator/coord-exec.js';
import type { CoordExec } from '../coordinator/coord-exec.js';
import { listArea, MAX_FILE_BYTES, planPrune, pruneArea, readCoordMemory } from './areas.js';

const BASE_SECONDS = 1_700_000_000;
const exec: CoordExec = createCoordExec(undefined);

function areaDir(): string {
  return mkdtempSync(join(tmpdir(), 'bullpen-memory-'));
}

/** Writes a file and gives it an mtime `ageRank` seconds after BASE_SECONDS (higher = newer). */
function writeAged(dir: string, name: string, bytes: number, ageRank: number): void {
  const path = join(dir, name);
  writeFileSync(path, 'x'.repeat(bytes));
  utimesSync(path, BASE_SECONDS + ageRank, BASE_SECONDS + ageRank);
}

test('over-quota area pruned oldest-first', async () => {
  const byCount = areaDir();
  for (let index = 0; index < 203; index += 1) writeAged(byCount, `note-${String(index).padStart(3, '0')}.md`, 10, index);
  assert.deepEqual(await pruneArea(exec, byCount), { removed: 3 });
  const left = readdirSync(byCount).sort();
  assert.equal(left.length, 200);
  for (const gone of ['note-000.md', 'note-001.md', 'note-002.md']) assert.equal(left.includes(gone), false, gone);
  assert.ok(left.includes('note-003.md'));

  // 36 files of 60 KiB = 2160 KiB > 2048 KiB: the two oldest go (34 x 60 = 2040 KiB fits).
  const byBytes = areaDir();
  const names = Array.from({ length: 36 }, (_, index) => `big-${String(index).padStart(2, '0')}.md`);
  // Written newest-first so creation order and age disagree: only the mtime decides.
  for (const [index, name] of [...names.entries()].reverse()) writeAged(byBytes, name, 60 * 1024, index);
  assert.deepEqual(await pruneArea(exec, byBytes), { removed: 2 });
  assert.deepEqual(readdirSync(byBytes).sort(), names.slice(2));

  // Within quota: nothing removed.
  assert.deepEqual(await pruneArea(exec, byBytes), { removed: 0 });
});

test('pruning removes subdirectories, symlinks, bad names and oversized files; a symlink target is untouched', async () => {
  const dir = areaDir();
  const outside = areaDir();
  writeFileSync(join(outside, 'precious.md'), 'keep me');
  writeAged(dir, 'good.md', 10, 1);
  writeAged(dir, 'Bad-Name.md', 10, 2);
  writeAged(dir, 'notes.txt', 10, 3);
  writeAged(dir, 'huge.md', MAX_FILE_BYTES + 1, 4);
  mkdirSync(join(dir, 'nested'));
  writeFileSync(join(dir, 'nested', 'inner.md'), 'x');
  symlinkSync(join(outside, 'precious.md'), join(dir, 'link.md'));
  symlinkSync(outside, join(dir, 'dirlink'));
  assert.deepEqual(await pruneArea(exec, dir), { removed: 6 });
  assert.deepEqual(readdirSync(dir), ['good.md']);
  assert.equal(readFileSync(join(outside, 'precious.md'), 'utf8'), 'keep me');
  assert.deepEqual(readdirSync(outside), ['precious.md']);
});

test('listArea reports symlinks as symlinks and readCoordMemory reads at most 64 KiB', async () => {
  const dir = areaDir();
  writeFileSync(join(dir, 'long.md'), 'a'.repeat(70_000));
  symlinkSync('/etc/hosts', join(dir, 'hosts.md'));
  const entries = await listArea(exec, dir);
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  assert.equal(byName.get('hosts.md')?.kind, 'symlink');
  assert.equal(byName.get('long.md')?.kind, 'file');
  assert.equal(byName.get('long.md')?.bytes, 70_000);
  assert.equal((await readCoordMemory(exec, join(dir, 'long.md'))).length, 65536);
});

test('a listing that fails is an error, not an empty area', async () => {
  const missing = join(areaDir(), 'missing');
  await assert.rejects(listArea(exec, missing), /listing .* failed/);
  await assert.rejects(pruneArea(exec, missing), /listing .* failed/);
  assert.equal(existsSync(missing), false);
});

test('planPrune breaks mtime ties by name and never removes a valid file under quota', () => {
  const file = (name: string, mtimeMs: number): { name: string; kind: 'file'; bytes: number; mtimeMs: number } => ({ name, kind: 'file', bytes: 1, mtimeMs });
  assert.deepEqual(planPrune([file('b.md', 1), file('a.md', 1)]), []);
  const many = Array.from({ length: 201 }, (_, index) => file(`n${String(index).padStart(3, '0')}.md`, 5));
  assert.deepEqual(planPrune(many), ['n000.md']);
});
