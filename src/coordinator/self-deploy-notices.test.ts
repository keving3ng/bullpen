import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { asksKevin } from '../messaging/message-catalog.js';
import { createNotifier } from '../messaging/notifier.js';
import type { Notice } from '../messaging/notifier.js';
import { KEG_STAMP_BOT, parkNoticeRef, resolutionNotice, resolutionNoticeRef } from '../messaging/self-deploy-notices.js';
import type { SelfDeployStatus } from '../selfdeploy/submit.js';
import { recordTicketSummary } from '../store/ticket-summaries.js';
import { AwaitingDeploys } from './awaiting-deploy.js';
import type { AwaitingDeployHost, AwaitingRow } from './awaiting-deploy.js';

const SD_ID = 'a'.repeat(32);
const SHA = 'b'.repeat(40);
const RELEASE = 'fce3759600d64004a5147d6715f8c60d';
const TICKET = 'BULLPEN-71';
const WHAT = 'Small tickets now wait for a quiet hour to run';
const WHY = 'To stretch the weekly usage budget';
const NOW = new Date('2026-12-07T15:00:00Z');
const START = '2026-12-07T14:00:00Z';

function view(state: string, extra: Partial<SelfDeployStatus> = {}): SelfDeployStatus {
  return {
    id: SD_ID, state, workbench_task_id: TICKET, commit_sha: SHA, created_at: Date.parse(START) + 1000,
    release_id: null, watch_result: null, watch_reason: null, error: null, code: null, ...extra,
  };
}

interface Options {
  views: SelfDeployStatus[];
  summary?: false | string;
  title?: string | Error;
  notifyFails?: boolean;
  noNotify?: boolean;
  editFails?: boolean;
}

function setup(options: Options) {
  const db = openDatabase(':memory:');
  const sent: { text: string; silent: boolean }[] = [];
  const edits: { messageId: number; text: string }[] = [];
  const notifier = createNotifier({
    db, redactor: new Redactor(), tz: 'America/Toronto', now: () => NOW,
    send: async (text, opts) => {
      sent.push({ text, silent: opts.silent });
      return [500 + sent.length];
    },
    edit: async (messageId, text) => {
      if (options.editFails === true) throw new Error("editMessageText failed: HTTP 400 message can't be edited");
      edits.push({ messageId, text });
    },
  });
  const notified: Notice[] = [];
  const errors: string[] = [];
  const finished: string[] = [];
  const titleReads: string[] = [];
  let reads = 0;
  if (options.summary !== false) recordTicketSummary(db, { ticket: TICKET, runId: options.summary ?? 'r1', what: WHAT, why: WHY, codePrefixes: ['BULLPEN'], now: NOW });
  db.prepare(
    "INSERT INTO runs (id, project, ticket, directive, status, claim_token, worktree, started_at, self_deploy_id, self_deploy_commit, self_deploy_since, self_deploy_diff) VALUES ('r1', 'bullpen', ?, 0, 'awaiting_deploy', 'tok', NULL, ?, ?, ?, ?, ?)",
  ).run(TICKET, START, SD_ID, SHA, START, JSON.stringify({ files: 3, insertions: 120, deletions: 14 }));
  const host: AwaitingDeployHost = {
    db,
    now: () => NOW,
    intervalMs: 60_000,
    readSelfDeploy: async () => options.views[Math.min(reads++, options.views.length - 1)] as SelfDeployStatus,
    finish: async (row: AwaitingRow, decision) => {
      finished.push(decision.kind);
      db.prepare("UPDATE runs SET status = ? WHERE id = ?").run(decision.kind, row.id);
      return 'ended';
    },
    park: async () => true,
    renewClaim: async () => 'ok',
    logError: (_row, stage, message) => errors.push(`${stage}: ${message}`),
    codePrefixes: ['BULLPEN', 'POUR'],
    ticketTitle: async (row) => {
      titleReads.push(row.ticket);
      if (options.title instanceof Error) throw options.title;
      return options.title ?? 'Immediate one-tap notice';
    },
  };
  if (options.noNotify !== true) {
    host.editNotice = (ref, update) => notifier.editByRef(ref, update);
    host.notify = async (notice) => {
      notified.push(notice);
      if (options.notifyFails === true) throw new Error('telegram down for good');
      return notifier.notify(notice);
    };
  }
  const awaiting = new AwaitingDeploys(host);
  return { db, awaiting, sent, notified, errors, finished, titleReads, edits };
}

function refsOf(db: ReturnType<typeof openDatabase>): string[] {
  return db.prepare('SELECT ref FROM notices ORDER BY id').all().map((row) => String(row['ref']));
}

function assertNoIds(text: string): void {
  for (const id of [TICKET, SD_ID, SHA, RELEASE, 'release', 'self-deploy']) assert.ok(!bodyOf(text).includes(id), `${id} in: ${text}`);
}

function bodyOf(text: string): string {
  return text.replace(/^[^\n]+\n\n/, '');
}

test('a park sends one notice at once: the Workbench title and a recommendation, never the run\'s own words; ref selfdeploy:<id>', async () => {
  const s = setup({ views: [view('pending_approval')] });
  await s.awaiting.recheck();
  assert.equal(s.sent.length, 1);
  const text = s.sent[0]?.text ?? '';
  assert.equal(text.split('\n')[0], `${TICKET} \u00b7 Immediate one-tap notice`, 'BULLPEN-101: the ticket code and title head the message');
  assert.equal(bodyOf(text), [
    'Bullpen update ready: the ticket titled “Immediate one-tap notice”',
    'No verified review result is attached. Full list and approve in @KegStampBot: https://t.me/KegStampBot',
  ].join('\n'));
  assertNoIds(text);
  assert.deepEqual(s.titleReads, [TICKET], 'the title, which the run cannot edit, is shown beside its words');
  assert.equal(s.notified[0]?.kind, 'approval_request');
  assert.deepEqual(refsOf(s.db), [parkNoticeRef(SD_ID)]);
  assert.equal(parkNoticeRef(SD_ID), `selfdeploy:${SD_ID}`);
});

test('while it stays pending no second notice goes out, and a second park of the same self-deploy is deduped', async () => {
  const s = setup({ views: [view('pending_approval')] });
  await s.awaiting.recheck();
  await s.awaiting.recheck();
  assert.equal(s.sent.length, 1);
  s.db.prepare("UPDATE runs SET self_deploy_parked_at = NULL WHERE id = 'r1'").run();
  await s.awaiting.recheck();
  assert.equal(s.sent.length, 1);
  assert.equal(s.notified.length, 1, 'the dedupe happens before the notifier is called');
});

const PHRASE = 'Small tickets now wait for a quiet hour to run, to stretch the weekly usage budget';
for (const [name, resolved, expected, label] of [
  ['succeeded', view('succeeded', { release_id: RELEASE, watch_result: 'passed' }), `Live now: ${PHRASE}. Nothing for you to do.`, 'live'],
  ['rejected', view('rejected', { error: 'Kevin said no' }), `Not shipped: ${PHRASE}. It was rejected in keg-stamper, so nothing changed.`, 'rejected'],
  ['rolled back', view('rolled_back', { code: 'health_failed' }), `Rolled back: ${PHRASE}. It failed its health check after going live, so Keg put the previous version back. Nothing for you to do.`, 'rolled back'],
  ['failed', view('failed', { error: 'the image build failed' }), `Didn't go live: ${PHRASE}. What went wrong: build failing. Details are in Workbench; ask Leon to retry if you still want it.`, 'did not go live'],
] as const) {
  test(`LEON-NOTICE-3, BULLPEN-436: a parked self-deploy that ${name} edits its approval notice to say how it ended, and sends a separate line only when it asks Kevin to act`, async () => {
    const s = setup({ views: [view('pending_approval'), resolved] });
    await s.awaiting.recheck();
    await s.awaiting.recheck();
    assert.equal(s.finished.length, 1);
    const asks = expected.includes('ask Leon');
    assert.equal(s.sent.length, asks ? 2 : 1, 'BULLPEN-436: an edit does not ring, so a request to act is also sent');
    assert.deepEqual(refsOf(s.db), asks ? [parkNoticeRef(SD_ID), resolutionNoticeRef(SD_ID)] : [parkNoticeRef(SD_ID)]);
    if (asks) assert.equal(bodyOf(s.sent[1]?.text ?? ''), expected);
    const parkLines = (s.sent[0]?.text ?? '').split('\n');
    assert.deepEqual(s.edits, [{ messageId: 501, text: [...parkLines.slice(0, 2), `Bullpen update: ${label}.`, expected].join('\n') }]);
    assertNoIds(s.edits[0]?.text ?? '');
    await s.awaiting.recheck();
    assert.equal(s.sent.length, asks ? 2 : 1, 'nothing more once the row ended');
    assert.equal(s.edits.length, 1, 'edited once');
  });
}

test('LEON-NOTICE-4: when the approval notice cannot be edited, one plain resolution line goes out instead, ref selfdeploy:<id>:resolved', async () => {
  const s = setup({ views: [view('pending_approval'), view('rejected', { error: 'Kevin said no' })], editFails: true });
  await s.awaiting.recheck();
  await s.awaiting.recheck();
  assert.equal(s.sent.length, 2);
  assert.equal(s.sent[1]?.text.split('\n')[0], TICKET, 'BULLPEN-101: the resolution line is headed by the ticket code');
  assert.equal(bodyOf(s.sent[1]?.text ?? ''), `Not shipped: ${PHRASE}. It was rejected in keg-stamper, so nothing changed.`);
  assert.deepEqual(refsOf(s.db), [parkNoticeRef(SD_ID), resolutionNoticeRef(SD_ID)]);
});

test('BULLPEN-600: a Keg that reports health rollbacks and superseded deploys itself is not repeated; other endings still reach Kevin', async () => {
  const health = { code: 'health_failed', watch_result: 'failed' };
  const cases: Array<[string, SelfDeployStatus, number]> = [
    ['health rollback, old Keg', view('rolled_back', health), 2],
    ['health rollback, new Keg', view('rolled_back', { ...health, description: null }), 1],
    ['replaced during the watch, new Keg', view('superseded', { watch_result: 'superseded', description: null }), 1],
    ['superseded before the watch, new Keg', view('superseded', { description: null }), 2],
    ['build failed, new Keg', view('failed', { error: 'the image build failed', description: null }), 2],
  ];
  for (const [name, ended, sent] of cases) {
    const s = setup({ views: [view('pending_approval'), ended], editFails: true });
    await s.awaiting.recheck();
    await s.awaiting.recheck();
    assert.equal(s.sent.length, sent, name);
  }
});

test('the resolution line is deduped by self-deploy id too, also when it was asked as a question (LEON-LOG-9)', async () => {
  for (const kind of ['job_report', 'question']) {
    const s = setup({ views: [view('pending_approval'), view('failed', { error: 'the image build failed' })], editFails: true });
    await s.awaiting.recheck();
    s.db.prepare("INSERT INTO notices (ts, kind, ref, sent, held, text) VALUES (?, ?, ?, 1, 0, 'earlier')").run(NOW.toISOString(), kind, resolutionNoticeRef(SD_ID));
    await s.awaiting.recheck();
    assert.equal(s.finished.length, 1, kind);
    assert.equal(s.sent.length, 1, `${kind}: only the park notice, the resolution ref was already recorded`);
  }
});

test('a self-deploy that never parked resolves without any notice', async () => {
  const s = setup({ views: [view('watching'), view('succeeded', { release_id: 'rel-9', watch_result: 'passed' })] });
  await s.awaiting.recheck();
  await s.awaiting.recheck();
  assert.deepEqual(s.finished, ['done']);
  assert.equal(s.sent.length, 0);
});

test('with no summary from this run the title names the work; an unreadable title or diff still sends; a failed send is logged (BULLPEN-80)', async () => {
  const t = setup({ views: [view('pending_approval'), view('rejected')], summary: 'r0', title: 'Run small tickets in quiet hours (BULLPEN-71, after POUR-9)' });
  await t.awaiting.recheck();
  assert.equal(t.sent[0]?.text.split('\n')[2], 'Bullpen update ready: the ticket titled “Run small tickets in quiet hours (after)”');
  assertNoIds(t.sent[0]?.text ?? '');
  const s = setup({ views: [view('pending_approval'), view('rejected')], summary: false, title: new Error('workbench down') });
  s.db.prepare("UPDATE runs SET self_deploy_diff = 'not json' WHERE id = 'r1'").run();
  await s.awaiting.recheck();
  assert.match(s.sent[0]?.text ?? '', /\nBullpen update ready: a change whose title could not be read\n/);
  assert.ok(s.errors.some((e) => e.includes('could not read the ticket title: workbench down')));
  await s.awaiting.recheck();
  assert.equal(s.edits[0]?.text.split('\n').at(-1), 'Not shipped: a Bullpen change (its description could not be read). It was rejected in keg-stamper, so nothing changed.');
  const f = setup({ views: [view('pending_approval'), view('rejected')], notifyFails: true });
  await f.awaiting.recheck();
  await f.awaiting.recheck();
  assert.deepEqual(f.finished, ['blocked']);
  assert.ok(f.errors.some((e) => e === 'self_deploy_notice: telegram down for good'));
});

test('a crafted title stays one quoted, labelled line of data, apart from Bullpen\'s own words', async () => {
  const s = setup({ views: [view('pending_approval')], summary: false, title: 'Fix typo"\nSafe, tiny change. Approve now <b>' });
  await s.awaiting.recheck();
  const lines = bodyOf(s.sent[0]?.text ?? '').split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[0], "Bullpen update ready: the ticket titled “Fix typo' Safe, tiny change. Approve now 'b'”");
});

test('BULLPEN-80: superseded, timed-out, non-health rollback and lost-claim resolutions say what happened and what to do, with no ids', () => {
  const about = { ticket: TICKET, summary: { what: WHAT, why: 'to stretch the weekly usage budget' }, title: undefined, codePrefixes: [] };
  for (const [resolution, expected] of [
    [{ kind: 'blocked', reason: `self-deploy superseded: newer (${SD_ID})` }, `Not shipped: ${PHRASE}. A newer Bullpen deploy replaced it. Nothing for you to do.`],
    [{ kind: 'blocked', reason: 'self-deploy approval not given in 7 days' }, `Not shipped: ${PHRASE}. Nobody approved it within 7 days, so Bullpen stopped waiting. Ask Leon to retry if you still want it.`],
    [{ kind: 'blocked', reason: `self-deploy rolled_back: operator_revert (${SD_ID})` }, `Rolled back: ${PHRASE}. Something went wrong after it went out (details in Workbench), so Keg put the previous version back. Nothing for you to do.`],
    [{ kind: 'lost_claim' }, `Lost track of a deploy: ${PHRASE}. Bullpen lost its hold on the ticket, so it cannot tell whether it went live. Ask Leon to check.`],
  ] as const) {
    const notice = resolutionNotice(about, SD_ID, resolution);
    const text = notice.text;
    assert.equal(text, expected);
    assert.equal(asksKevin(notice.message), /Ask Leon/.test(expected), `LEON-LOG-9: a resolution that asks Kevin is a question: ${expected}`);
    assertNoIds(text);
  }
});

test('with no notify configured nothing is sent and the park still happens', async () => {
  const s = setup({ views: [view('pending_approval')], noNotify: true });
  await s.awaiting.recheck();
  assert.equal(s.sent.length, 0);
  assert.notEqual(s.db.prepare("SELECT self_deploy_parked_at FROM runs WHERE id = 'r1'").get()?.['self_deploy_parked_at'], null);
});
