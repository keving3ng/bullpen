import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { linuxOnly } from '../linux-only.js';
import { shareOwnFilesCommand } from './slots.js';

const SWAP_AFTER_LISTING = `
const fs = require('node:fs');
const list = fs.readdirSync;
fs.readdirSync = (...args) => {
  const entries = list(...args);
  if (entries.some((entry) => entry.name === 'swapped')) {
    fs.renameSync(process.env.ENTRY, process.env.ENTRY + '.gone');
    fs.symlinkSync(process.env.TARGET, process.env.ENTRY);
  }
  return entries;
};
`;

const modeOf = (path: string): number => statSync(path).mode & 0o7777;

test('BULLPEN-717: sharing memory notes does not follow a symlink swapped in after an entry was listed', linuxOnly('reads open folders through /proc/self/fd'), () => {
  for (const kind of ['file', 'directory'] as const) {
    const root = mkdtempSync(join(tmpdir(), 'bullpen-share-'));
    const [area, own, secretDir, hook] = [join(root, 'area'), join(root, 'area', 'own'), join(root, 'private'), join(root, 'hook.cjs')];
    const entry = join(area, 'swapped');
    const secret = join(secretDir, 'token');
    mkdirSync(area);
    mkdirSync(own, { mode: 0o700 });
    writeFileSync(join(own, 'note.md'), 'note', { mode: 0o600 });
    mkdirSync(secretDir, { mode: 0o700 });
    writeFileSync(secret, 'secret', { mode: 0o600 });
    if (kind === 'file') writeFileSync(entry, 'note', { mode: 0o600 });
    else mkdirSync(entry, { mode: 0o700 });
    writeFileSync(hook, SWAP_AFTER_LISTING);
    chmodSync(secret, 0o600);
    const [command = '', ...args] = shareOwnFilesCommand([area], process.getuid?.() ?? 0);
    execFileSync(command, ['--require', hook, ...args], { env: { ENTRY: entry, TARGET: kind === 'file' ? secret : secretDir } });
    assert.equal(lstatSync(entry).isSymbolicLink(), true, kind);
    assert.deepEqual([modeOf(secretDir), modeOf(secret)], [0o700, 0o600], kind);
    assert.deepEqual([modeOf(own), modeOf(join(own, 'note.md'))], [0o2770, 0o660], kind);
  }
});
