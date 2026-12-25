import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { linuxOnly } from '../linux-only.js';
import { MAX_CHOICE_IMAGE_BYTES, readChoiceImages } from './choice-images.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 3]);

test('BULLPEN-122: screenshots are read only from the run\'s worktree, only as PNG or JPEG within the size limit (security)', linuxOnly('the reader checks the opened file through /proc/self/fd'), () => {
  const base = mkdtempSync(join(tmpdir(), 'choice-'));
  try {
    const worktree = join(base, 'worktree');
    mkdirSync(join(worktree, 'shots'), { recursive: true });
    writeFileSync(join(base, 'secret.png'), PNG);
    writeFileSync(join(worktree, 'shots', 'a.png'), PNG);
    writeFileSync(join(worktree, 'shots', 'b.jpg'), JPEG);
    writeFileSync(join(worktree, 'shots', 'notes.txt'), 'hello');
    writeFileSync(join(worktree, 'shots', 'big.png'), Buffer.concat([PNG, Buffer.alloc(MAX_CHOICE_IMAGE_BYTES)]));
    symlinkSync(join(base, 'secret.png'), join(worktree, 'shots', 'link.png'));
    symlinkSync(base, join(worktree, 'up'));
    linkSync(join(base, 'secret.png'), join(worktree, 'shots', 'hard.png'));
    assert.deepEqual(readChoiceImages(worktree, ['shots/a.png', 'shots/b.jpg']).map((image) => Buffer.from(image)), [PNG, JPEG]);
    const refused: [string, RegExp][] = [
      ['../secret.png', /not a path inside the worktree/],
      [join(base, 'secret.png'), /not a path inside the worktree/],
      ['shots/link.png', /leads outside the worktree/],
      ['up/secret.png', /leads outside the worktree/],
      ['shots/hard.png', /has other links/],
      ['shots/notes.txt', /not a PNG or JPEG/],
      ['shots/big.png', /over 5 MB/],
      ['shots', /not a regular file/],
      ['shots/missing.png', /could not be read/],
    ];
    for (const [name, reason] of refused) assert.throws(() => readChoiceImages(worktree, ['shots/a.png', name]), reason, name);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
