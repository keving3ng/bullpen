import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../store/db.js';
import { isBotPhotoCommand, setPhotoFromCommand } from './bot-photo.js';
import type { OwnerPhoto } from '../telegram.js';

const GROUP = -100777;

function setup(opts: { group?: boolean; fail?: string } = {}) {
  const db = openDatabase(':memory:');
  if (opts.group === true) db.prepare('INSERT INTO telegram_group (id, chat_id, set_at) VALUES (1, ?, ?)').run(GROUP, '2026-12-15T00:00:00Z');
  const calls: string[] = [];
  const replies: string[] = [];
  const deps = {
    db,
    downloadFile: async (fileId: string) => { calls.push(`download ${fileId}`); return new Uint8Array([0x89, 0x50]); },
    setProfilePhoto: async (photo: Uint8Array) => { if (opts.fail !== undefined) throw new Error(opts.fail); calls.push(`profile ${photo.length}`); },
    setChatPhoto: async (chatId: number, photo: Uint8Array) => { if (opts.fail !== undefined) throw new Error(opts.fail); calls.push(`chat ${chatId} ${photo.length}`); },
    reply: async (text: string) => { replies.push(text); },
  };
  return { deps, calls, replies };
}

const photo = (caption: string, extra: Partial<OwnerPhoto> = {}): OwnerPhoto => ({ fileId: 'F1', messageId: 7, caption, ...extra });

test('BULLPEN-124: only Kevin\'s own /botphoto or /groupphoto caption is a photo command; a forwarded one is outside content', () => {
  const cases: [OwnerPhoto, boolean][] = [
    [photo('/botphoto'), true],
    [photo(' /GroupPhoto@leon_bot '), true],
    [photo('/botphoto please'), false],
    [photo('a screenshot of the bug'), false],
    [photo('/botphoto', { forwarded: true }), false],
  ];
  for (const [input, expected] of cases) assert.equal(isBotPhotoCommand(input), expected, JSON.stringify(input));
});

test('BULLPEN-124: /botphoto sets Leon\'s profile photo and /groupphoto the adopted group\'s photo, then Kevin is told', async () => {
  const t = setup({ group: true });
  await setPhotoFromCommand(t.deps, photo('/botphoto'));
  await setPhotoFromCommand(t.deps, photo('/groupphoto'));
  assert.deepEqual(t.calls, ['download F1', 'profile 2', 'download F1', `chat ${GROUP} 2`]);
  assert.deepEqual(t.replies, ['Done: that picture is now my profile photo.', 'Done: that picture is now the project group\'s photo.']);
});

test('BULLPEN-124: no group, an oversized picture or a Telegram refusal changes nothing and says why', async () => {
  const noGroup = setup();
  await setPhotoFromCommand(noGroup.deps, photo('/groupphoto'));
  assert.deepEqual(noGroup.calls, []);
  assert.match(noGroup.replies[0] ?? '', /\/usegroup/);
  const big = setup();
  await setPhotoFromCommand(big.deps, photo('/botphoto', { fileId: undefined }));
  assert.deepEqual(big.calls, []);
  assert.match(big.replies[0] ?? '', /too big/);
  const refused = setup({ group: true, fail: 'setChatPhoto failed: HTTP 400' });
  await setPhotoFromCommand(refused.deps, photo('/groupphoto'));
  assert.match(refused.replies[0] ?? '', /HTTP 400\)\. Leon must be an admin/);
});
