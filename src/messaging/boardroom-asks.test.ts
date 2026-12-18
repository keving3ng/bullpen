import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { OpenBoardroomAsk, WorkbenchAskClient } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import type { Notice } from './notifier.js';
import { approveTapReply, askNotice, loadApproveToken, parseApproveTap, postOpenAsks, REFUSED_TEXT } from './boardroom-asks.js';

const ASK: OpenBoardroomAsk = { id: 'BR-A91F515D', version: 2, what: 'Raise the trial price', why: 'Flat conversion', defaultAction: 'keep it', deadline: 0 };

function fakeAsks(asks: OpenBoardroomAsk[], refuse = false): { client: WorkbenchAskClient; approvals: string[][] } {
  const approvals: string[][] = [];
  const client: WorkbenchAskClient = {
    listOpenAsks: async () => asks,
    approveAsk: async (askId, version, telegramUserId) => {
      approvals.push([askId, String(version), telegramUserId]);
      return refuse ? 'refused' : 'approved';
    },
  };
  return { client, approvals };
}

test('BULLPEN-220: an Approve button names the Ask and its version, and only that version is parsed back', () => {
  assert.deepEqual(parseApproveTap('bra:BR-A91F515D:2'), { askId: 'BR-A91F515D', version: 2 });
  for (const data of ['ask:1:0', 'bra:BR-A91F515D', 'bra:BR-A91F515D:x', 'bra:BR-A91F515D:2:extra']) {
    assert.equal(parseApproveTap(data), undefined, data);
  }
  assert.deepEqual(askNotice(ASK).buttons, [{ label: 'Approve', data: 'bra:BR-A91F515D:2' }]);
});

test('BULLPEN-220: each open Ask is posted once per version, and a new version is posted again', async () => {
  const db = openDatabase(':memory:');
  const posted: Notice[] = [];
  const notify = async (notice: Notice): Promise<void> => { posted.push(notice); };
  const redactor = new Redactor();
  await postOpenAsks({ db, redactor, asks: fakeAsks([ASK]).client, notify });
  await postOpenAsks({ db, redactor, asks: fakeAsks([ASK]).client, notify });
  await postOpenAsks({ db, redactor, asks: fakeAsks([{ ...ASK, version: 3 }]).client, notify });
  assert.deepEqual(posted.map((notice) => notice.buttons?.[0]?.data), ['bra:BR-A91F515D:2', 'bra:BR-A91F515D:3']);
});

test('BULLPEN-220: a press approves that version for Kevin\'s Telegram id', async () => {
  const { client, approvals } = fakeAsks([]);
  const reply = await approveTapReply({ asks: client, ownerTelegramId: 42 }, 'bra:BR-A91F515D:2');
  assert.equal(reply, 'Approved BR-A91F515D.');
  assert.deepEqual(approvals, [['BR-A91F515D', '2', '42']]);
});

test('BULLPEN-220: a stale press is refused and says so, nothing else changes', async () => {
  const { client } = fakeAsks([], true);
  assert.equal(await approveTapReply({ asks: client, ownerTelegramId: 42 }, 'bra:BR-A91F515D:1'), REFUSED_TEXT);
});

test('BULLPEN-220: data that is not an Ask button is left to the other handlers', async () => {
  const { client } = fakeAsks([]);
  assert.equal(await approveTapReply({ asks: client, ownerTelegramId: 42 }, 'ask:1:0'), undefined);
});

test('BULLPEN-220: a missing or empty approve token turns the Ask buttons off, with a warning', async () => {
  const warnings: string[] = [];
  const warn = (message: string): void => { warnings.push(message); };
  assert.equal(await loadApproveToken(async () => '', warn), undefined);
  assert.equal(await loadApproveToken(async () => { throw new Error('vault unavailable'); }, warn), undefined);
  assert.deepEqual(warnings, ['vault unavailable']);
});
