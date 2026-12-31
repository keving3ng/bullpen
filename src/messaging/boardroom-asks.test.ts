import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { OpenBoardroomAsk, WorkbenchAskClient } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { createNotifier } from './notifier.js';
import type { Notice, Notifier } from './notifier.js';
import { approveTapReply, askNotice, CLOSED_QUESTION_TEXT, UNRECORDED_ANSWER_TEXT, UNRECORDED_APPROVAL_TEXT, loadApproveToken, parseApproveTap, postOpenAsks, REFUSED_TEXT } from './boardroom-asks.js';

const ASK: OpenBoardroomAsk = { id: 'BR-A91F515D', version: 2, what: 'Raise the trial price', why: 'Flat conversion', defaultAction: 'keep it', deadline: 0 };

function tapStore() {
  return { db: openDatabase(':memory:'), redactor: new Redactor() };
}

function fakeAsks(asks: OpenBoardroomAsk[], refuse = false): { client: WorkbenchAskClient; approvals: string[][]; answers: string[][]; shown: string[][] } {
  const approvals: string[][] = [];
  const answers: string[][] = [];
  const shown: string[][] = [];
  const client: WorkbenchAskClient = {
    listOpenAsks: async () => asks,
    recordDecision: async () => {},
    approveAsk: async (askId, version, telegramUserId) => {
      approvals.push([askId, String(version), telegramUserId]);
      return refuse ? 'refused' : 'approved';
    },
    answerQuestion: async (askId, version, outcome, telegramUserId) => {
      answers.push([askId, String(version), outcome, telegramUserId]);
      return refuse ? 'refused' : 'approved';
    },
    reportQuestionShown: async (askId, telegramUserId) => {
      shown.push([askId, telegramUserId]);
    },
  };
  return { client, approvals, answers, shown };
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
  await postOpenAsks({ db, redactor, ownerTelegramId: 42, asks: fakeAsks([ASK]).client, notifier, now });
  await postOpenAsks({ db, redactor, ownerTelegramId: 42, asks: fakeAsks([ASK]).client, notifier, now });
  await postOpenAsks({ db, redactor, ownerTelegramId: 42, asks: fakeAsks([{ ...ASK, version: 3 }]).client, notifier, now });
  assert.deepEqual(posted.map((notice) => notice.buttons?.[0]?.data), ['bra:BR-A91F515D:2', 'bra:BR-A91F515D:3']);
});

test('BULLPEN-220: a press approves that version for Kevin\'s Telegram id', async () => {
  const { client, approvals } = fakeAsks([]);
  const reply = await approveTapReply({ ...tapStore(), asks: client, ownerTelegramId: 42 }, 'bra:BR-A91F515D:2');
  assert.equal(reply, 'Approved BR-A91F515D.');
  assert.deepEqual(approvals, [['BR-A91F515D', '2', '42']]);
});

test('BULLPEN-220: a stale press is refused and says so, nothing else changes', async () => {
  const { client } = fakeAsks([], true);
  assert.equal(await approveTapReply({ ...tapStore(), asks: client, ownerTelegramId: 42 }, 'bra:BR-A91F515D:1'), REFUSED_TEXT);
});

test('BULLPEN-220: data that is not an Ask button is left to the other handlers', async () => {
  const { client } = fakeAsks([]);
  assert.equal(await approveTapReply({ ...tapStore(), asks: client, ownerTelegramId: 42 }, 'ask:1:0'), undefined);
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
  const shown = new Map<number, { text: string; buttons: string[]; labels?: string[] }>();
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
      shown.set(nextId, { text, buttons: (opts.buttons ?? []).map((button) => button.data), labels: (opts.buttons ?? []).map((button) => button.label) });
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
  const post = (ask: OpenBoardroomAsk): Promise<void> => postOpenAsks({ db, redactor, ownerTelegramId: 42, asks: fakeAsks([ask]).client, notifier, now });
  return { shown, post, store: { db, redactor } };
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
  assert.equal(await approveTapReply({ ...tapStore(), asks: client, ownerTelegramId: 42 }, staleButton), REFUSED_TEXT);
  assert.deepEqual(approvals, [['BR-A91F515D', '2', '42']]);
});

test('LEON-NOTICE-7: a lower version listed after a higher one never marks the higher one as replaced', async () => {
  const chat = telegramChat(false);
  await chat.post({ ...ASK, version: 3 });
  await chat.post(ASK);
  assert.deepEqual(chat.shown.get(101)?.buttons, ['bra:BR-A91F515D:3']);
  assert.doesNotMatch(chat.shown.get(101)?.text ?? '', /Replaced/);
});

const QUESTION: OpenBoardroomAsk = { ...ASK, id: 'BR-Q1', version: 1, question: { recommendation: 'Rotate', options: ['Rotate', 'Wait'] } };

test('BULLPEN-494: a question is posted once with its options, and reported shown only once Telegram has it', async () => {
  const db = openDatabase(':memory:');
  const posted: Notice[] = [];
  let topic = false;
  const notifier: Pick<Notifier, 'notify' | 'editByRef'> = {
    notify: async (notice) => {
      if (!topic) return 'no_topic';
      posted.push(notice);
      return 'sent';
    },
    editByRef: async () => [],
  };
  const { client, shown } = fakeAsks([QUESTION]);
  const deps = { db, redactor: new Redactor(), ownerTelegramId: 42, asks: client, notifier, now: (): Date => new Date('2026-12-22T15:00:00Z') };
  await postOpenAsks({ ...deps, notifier: { ...notifier, notify: async (notice) => (notice.ref === 'boardroom_topic_missing' ? 'sent' : 'no_topic') } });
  assert.deepEqual(shown, []);
  topic = true;
  await postOpenAsks(deps);
  await postOpenAsks(deps);
  assert.deepEqual(posted.map((notice) => notice.buttons?.map((button) => button.data)), [['brq:BR-Q1:1:0', 'brq:BR-Q1:1:1']]);
  assert.deepEqual(shown, [['BR-Q1', '42'], ['BR-Q1', '42']]);
});

test('BULLPEN-499: a refused shown receipt does not stop later Asks from being posted, and the run still reports it', async () => {
  const posted: string[] = [];
  const notifier: Pick<Notifier, 'notify' | 'editByRef'> = {
    notify: async (notice) => { posted.push(notice.ref ?? ''); return 'sent'; },
    editByRef: async () => [],
  };
  const client = { ...fakeAsks([QUESTION, ASK]).client, reportQuestionShown: async () => Promise.reject(new Error('409')) };
  const deps = { ...tapStore(), ownerTelegramId: 42, asks: client, notifier, now: (): Date => new Date('2026-12-22T15:00:00Z') };
  await assert.rejects(postOpenAsks(deps), /BR-Q1.*409/);
  assert.equal(posted.length, 2);
});

test('BULLPEN-499: a refused shown receipt is still reported when a later Ask finds no topic', async () => {
  const notifier: Pick<Notifier, 'notify' | 'editByRef'> = {
    notify: async (notice) => (notice.ref === askNotice(ASK).ref ? 'no_topic' : 'sent'),
    editByRef: async () => [],
  };
  const client = { ...fakeAsks([QUESTION, ASK]).client, reportQuestionShown: async () => Promise.reject(new Error('409')) };
  const deps = { ...tapStore(), ownerTelegramId: 42, asks: client, notifier, now: (): Date => new Date('2026-12-22T15:00:00Z') };
  await assert.rejects(postOpenAsks(deps), /BR-Q1.*409/);
});

test('BULLPEN-494: a tap records the option that was shown, even behind another question, and a failed one is sent again', async () => {
  const chat = telegramChat(false);
  await chat.post(QUESTION);
  assert.match(chat.shown.get(101)?.text ?? '', /Recommended: Rotate/);
  const { client, answers } = fakeAsks([]);
  const deps = { ...chat.store, asks: client, ownerTelegramId: 42 };
  assert.equal(await approveTapReply(deps, 'brq:BR-Q1:1:1'), 'Recorded "Wait" for BR-Q1.');
  for (const stale of ['brq:BR-OLD:1:0', 'brq:BR-Q1:2:0', 'brq:BR-Q1:1:7']) {
    assert.equal(await approveTapReply(deps, stale), CLOSED_QUESTION_TEXT, stale);
  }
  assert.deepEqual(answers, [['BR-Q1', '1', 'Wait', '42']]);
  const down = { ...client, answerQuestion: async () => Promise.reject(new Error('502')) };
  assert.equal(await approveTapReply({ ...deps, asks: down }, 'brq:BR-Q1:1:0'), UNRECORDED_ANSWER_TEXT);
  await chat.post(QUESTION);
  assert.deepEqual(chat.shown.get(102)?.buttons, ['brq:BR-Q1:1:0', 'brq:BR-Q1:1:1']);
});

test('BULLPEN-733: an Approve tap Workbench fails on says it was not recorded, and the same version is posted again once with a working button', async () => {
  const chat = telegramChat(false);
  await chat.post(ASK);
  const { client, approvals } = fakeAsks([]);
  const deps = { ...chat.store, asks: client, ownerTelegramId: 42 };
  const down = { ...client, approveAsk: async () => Promise.reject(new Error('Workbench timed out')) };
  assert.equal(await approveTapReply({ ...deps, asks: down }, 'bra:BR-A91F515D:2'), UNRECORDED_APPROVAL_TEXT);
  const errors = chat.store.db.prepare("SELECT payload FROM events WHERE kind = 'error'").all().map((row) => JSON.parse(String(row['payload'])) as unknown);
  assert.deepEqual(errors, [{ stage: 'boardroom_approve', message: 'Workbench timed out' }]);
  await chat.post(ASK);
  await chat.post(ASK);
  assert.deepEqual([...chat.shown.keys()], [101, 102]);
  const button = chat.shown.get(102)?.buttons[0] ?? '';
  assert.equal(await approveTapReply(deps, button), 'Approved BR-A91F515D.');
  assert.deepEqual(approvals, [['BR-A91F515D', '2', '42']]);
});

test('BULLPEN-494: question text and options reach Telegram as written', async () => {
  const chat = telegramChat(false);
  const options = ['Ship src/config/a.ts', 'Ship src/config/b.ts'];
  await chat.post({ ...QUESTION, why: 'Disk full.\nDetails: deletes videos', question: { recommendation: 'Ship src/config/a.ts', options } });
  assert.match(chat.shown.get(101)?.text ?? '', /Details: deletes videos\nRecommended: Ship src\/config\/a\.ts/);
  assert.deepEqual(chat.shown.get(101)?.labels, options);
});

test('BENCH-309: an answer button shows the effect from its field ahead of the option text', () => {
  const question = { recommendation: 'Rotate', options: ['Rotate', 'Goes ahead: wait'], effects: ['proceed', 'refuse'] };
  assert.deepEqual(askNotice({ ...QUESTION, question }).buttons?.map((button) => button.label), ['Goes ahead: Rotate', 'Holds the ticket: Goes ahead: wait']);
});
