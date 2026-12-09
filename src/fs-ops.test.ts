import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { realFsOps } from './fs-ops.js';

const mode = (path: string): number => statSync(path).mode & 0o777;

function plantSymlinkToFile(): { dir: string; link: string; target: string } {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-fsops-'));
  const target = join(dir, 'target');
  writeFileSync(target, 'secret', { mode: 0o644 });
  chmodSync(target, 0o644); // BULLPEN-110: the create mode is masked by the umask; the asserts compare exact modes.
  const link = join(dir, 'link');
  symlinkSync(target, link);
  return { dir, link, target };
}

test('kind reports symlinks without following them', () => {
  const { dir, link, target } = plantSymlinkToFile();
  assert.equal(realFsOps.kind(link), 'symlink');
  assert.equal(realFsOps.kind(target), 'file');
  assert.equal(realFsOps.kind(dir), 'directory');
  assert.equal(realFsOps.kind(join(dir, 'missing')), 'missing');
});

test('chmod and chown refuse a symlink and leave its target untouched', () => {
  const { link, target } = plantSymlinkToFile();
  assert.throws(() => realFsOps.chmod(link, 0o600));
  assert.throws(() => realFsOps.chown(link, process.getuid?.() ?? 0, process.getgid?.() ?? 0));
  assert.equal(mode(target), 0o644);
});

test('chmod works on real files and directories', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-fsops-'));
  const file = join(dir, 'f');
  writeFileSync(file, 'x', { mode: 0o644 });
  realFsOps.chmod(file, 0o600);
  realFsOps.chmod(dir, 0o711);
  assert.equal(mode(file), 0o600);
  assert.equal(mode(dir), 0o711);
});

test('mkdirNew and writeNewFile refuse a pre-planted symlink', () => {
  const { dir, link, target } = plantSymlinkToFile();
  const dirTarget = join(dir, 'dir-target');
  mkdirSync(dirTarget);
  const dirLink = join(dir, 'dir-link');
  symlinkSync(dirTarget, dirLink);
  assert.throws(() => realFsOps.mkdirNew(dirLink, 0o700));
  assert.throws(() => realFsOps.writeNewFile(link, 'token', 0o600));
  assert.equal(mode(target), 0o644);
});
