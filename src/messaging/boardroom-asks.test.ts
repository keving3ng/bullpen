import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { OpenBoardroomAsk, WorkbenchAskClient } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { createNotifier } from './notifier.js';
import type { Notice, Notifier } from './notifier.js';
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
  const notifier: Pick<Notifier, 'notify' | 'editByRef'> = {
    notify: async (notice) => { posted.push(notice); return 'sent'; },
    editByRef: async () => [],
  };
  const redactor = new Redactor();
  const now = (): Date => new Date('2026-12-22T15:00:00Z');
  await postOpenAsks({ db, redactor, asks: fakeAsks([ASK]).client, notifier, now });
  await postOpenAsks({ db, redactor, asks: fakeAsks([ASK]).client, notifier, now });
  await postOpenAsks({ db, redactor, asks: fakeAsks([{ ...ASK, version: 3 }]).client, notifier, now });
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

function telegramChat(refuseFirstEdit: boolean) {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const shown = new Map<number, { text: string; buttons: string[] }>();
  let nextId = 100;
  let refuseEdit = refuseFirstEdit;
  const now = (): Date => new Date('2026-12-22T15:00:00Z');
  const notifier = createNotifier({
    db,
    redactor,
    tz: 'America/Toronto',
    now,
    topicReady: async () => true,
    send: async (text, opts) => {
      nextId += 1;
      shown.set(nextId, { text, buttons: (opts.buttons ?? []).map((button) => button.data) });
      return [nextId];
    },
    edit: async (messageId, text, opts) => {
      if (refuseEdit) {
        refuseEdit = false;
        throw new Error("editMessageText failed: HTTP 400 message can't be edited");
      }
      shown.set(messageId, { text, buttons: (opts.buttons ?? []).map((button) => button.data) });
    },
  });
  const post = (ask: OpenBoardroomAsk): Promise<void> => postOpenAsks({ db, redactor, asks: fakeAsks([ask]).client, notifier, now });
  return { shown, post };
}

test('LEON-NOTICE-1: a new version of an Ask is sent as a new message; the old one loses its Approve button and says it was replaced', async () => {
  const chat = telegramChat(false);
  await chat.post(ASK);
  await chat.post({ ...ASK, version: 3, what: 'Raise the trial price to 12' });
  const fresh = chat.shown.get(102);
  assert.match(fresh?.text ?? '', /version 3/);
  assert.match(fresh?.text ?? '', /Raise the trial price to 12/);
  assert.deepEqual(fresh?.buttons, ['bra:BR-A91F515D:3']);
  const old = chat.shown.get(101);
  assert.deepEqual(old?.buttons, []);
  assert.match(old?.text ?? '', /version 2/);
  assert.match(old?.text ?? '', /Replaced by version 3/);
});

test('LEON-NOTICE-2: when the old message cannot be edited, the new version is still sent and a tap on the old button is refused by Workbench', async () => {
  const chat = telegramChat(true);
  await chat.post(ASK);
  await chat.post({ ...ASK, version: 3 });
  assert.deepEqual(chat.shown.get(102)?.buttons, ['bra:BR-A91F515D:3']);
  const staleButton = chat.shown.get(101)?.buttons[0] ?? '';
  assert.equal(staleButton, 'bra:BR-A91F515D:2');
  const { client, approvals } = fakeAsks([], true);
  assert.equal(await approveTapReply({ asks: client, ownerTelegramId: 42 }, staleButton), REFUSED_TEXT);
  assert.deepEqual(approvals, [['BR-A91F515D', '2', '42']]);
});

test('LEON-NOTICE-7: a lower version listed after a higher one never marks the higher one as replaced', async () => {
  const chat = telegramChat(false);
  await chat.post({ ...ASK, version: 3 });
  await chat.post(ASK);
  assert.deepEqual(chat.shown.get(101)?.buttons, ['bra:BR-A91F515D:3']);
  assert.doesNotMatch(chat.shown.get(101)?.text ?? '', /Replaced/);
});
