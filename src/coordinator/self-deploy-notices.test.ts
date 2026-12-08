import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { createNotifier } from '../messaging/notifier.js';
import type { Notice } from '../messaging/notifier.js';
import { KEG_STAMP_BOT, parkNoticeRef, resolutionNoticeRef } from '../messaging/self-deploy-notices.js';
import type { SelfDeployStatus } from '../selfdeploy/submit.js';
import { recordTicketSummary } from '../store/ticket-summaries.js';
import { AwaitingDeploys } from './awaiting-deploy.js';
import type { AwaitingDeployHost, AwaitingRow } from './awaiting-deploy.js';

/**
 * BULLPEN-56: one notice when a self-deploy parks for Kevin's approval, one line when it resolves, deduped by id.
 * BULLPEN-80: each says what changed and why (the run's stored summary, else the title) and what Kevin must do,
 * with no ticket code, self-deploy or release id, or commit hash. The examples are the BULLPEN-71 deploy.
 */

const SD_ID = 'a'.repeat(32);
const SHA = 'b'.repeat(40);
const RELEASE = 'fce3759600d64004a5147d6715f8c60d';
const TICKET = 'BULLPEN-71';
const WHAT = 'Simple tickets now run on Sonnet instead of Opus';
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
  /** The run's plain what-and-why; recorded unless false. */
  summary?: false;
  title?: string | Error;
  notifyFails?: boolean;
  noNotify?: boolean;
}

function setup(options: Options) {
  const db = openDatabase(':memory:');
  const sent: { text: string; silent: boolean }[] = [];
  const notifier = createNotifier({ db, redactor: new Redactor(), tz: 'America/Toronto', now: () => NOW, send: async (text, opts) => { sent.push({ text, silent: opts.silent }); } });
  const notified: Notice[] = [];
  const errors: string[] = [];
  const finished: string[] = [];
  const titleReads: string[] = [];
  let reads = 0;
  if (options.summary !== false) recordTicketSummary(db, TICKET, WHAT, WHY, NOW);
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
    },
    park: async () => true,
    renewClaim: async () => 'ok',
    logError: (_row, stage, message) => errors.push(`${stage}: ${message}`),
    ticketTitle: async (row) => {
      titleReads.push(row.ticket);
      if (options.title instanceof Error) throw options.title;
      return options.title ?? 'Immediate one-tap notice';
    },
  };
  if (options.noNotify !== true) {
    host.notify = async (notice) => {
      notified.push(notice);
      if (options.notifyFails === true) throw new Error('telegram down for good');
      return notifier.notify(notice);
    };
  }
  const awaiting = new AwaitingDeploys(host);
  return { db, awaiting, sent, notified, errors, finished, titleReads };
}

function refsOf(db: ReturnType<typeof openDatabase>): string[] {
  return db.prepare('SELECT ref FROM notices ORDER BY id').all().map((row) => String(row['ref']));
}

/** BULLPEN-80: nothing Kevin cannot read: no ticket code, self-deploy or release id, or commit hash. */
function assertNoIds(text: string): void {
  for (const id of [TICKET, SD_ID, SHA, RELEASE, 'release', 'self-deploy']) assert.ok(!text.includes(id), `${id} in: ${text}`);
}

test('a park sends one notice at once: what and why, the one step in @KegStampBot, whose words they are; ref selfdeploy:<id>', async () => {
  const s = setup({ views: [view('pending_approval')] });
  await s.awaiting.recheck();
  assert.equal(s.sent.length, 1);
  const text = s.sent[0]?.text ?? '';
  assert.equal(text, [
    'Bullpen update ready, needs your OK: Simple tickets now run on Sonnet instead of Opus, to stretch the weekly usage budget.',
    `Approve or reject it in ${KEG_STAMP_BOT}: https://t.me/KegStampBot`,
    'As the run describes it (3 files, +120 -14 lines); keg-stamper shows what Keg checked.',
  ].join('\n'));
  assertNoIds(text);
  assert.deepEqual(s.titleReads, [], 'with a summary, Workbench is not read');
  assert.equal(s.notified[0]?.kind, 'approval_request');
  assert.deepEqual(refsOf(s.db), [parkNoticeRef(SD_ID)]);
  assert.equal(parkNoticeRef(SD_ID), `selfdeploy:${SD_ID}`);
});

test('while it stays pending no second notice goes out, and a second park of the same self-deploy is deduped', async () => {
  const s = setup({ views: [view('pending_approval')] });
  await s.awaiting.recheck();
  await s.awaiting.recheck();
  assert.equal(s.sent.length, 1);
  // A park repeated for the same self-deploy id (e.g. the park write was cleared) sends nothing new.
  s.db.prepare("UPDATE runs SET self_deploy_parked_at = NULL WHERE id = 'r1'").run();
  await s.awaiting.recheck();
  assert.equal(s.sent.length, 1);
  assert.equal(s.notified.length, 1, 'the dedupe happens before the notifier is called');
});

const PHRASE = 'Simple tickets now run on Sonnet instead of Opus, to stretch the weekly usage budget';
for (const [name, resolved, expected] of [
  ['succeeded', view('succeeded', { release_id: RELEASE, watch_result: 'passed' }), `Live now: ${PHRASE}. Nothing for you to do.`],
  ['rejected', view('rejected', { error: 'Kevin said no' }), `Not shipped: ${PHRASE}. It was rejected in keg-stamper, so nothing changed.`],
  ['rolled back', view('rolled_back', { code: 'health_failed' }), `Rolled back: ${PHRASE}. It failed its health check after going live, so Keg put the previous version back. Nothing for you to do.`],
  ['failed', view('failed', { error: 'the image build failed' }), `Didn't go live: ${PHRASE}. What went wrong: build failing. Details are in Workbench; ask Leon to retry if you still want it.`],
] as const) {
  test(`a parked self-deploy that ${name} gets one plain resolution line, ref selfdeploy:<id>:resolved`, async () => {
    const s = setup({ views: [view('pending_approval'), resolved] });
    await s.awaiting.recheck();
    await s.awaiting.recheck();
    assert.equal(s.finished.length, 1);
    assert.equal(s.sent.length, 2);
    assert.equal(s.sent[1]?.text, expected);
    assertNoIds(s.sent[1]?.text ?? '');
    assert.deepEqual(refsOf(s.db), [parkNoticeRef(SD_ID), resolutionNoticeRef(SD_ID)]);
    await s.awaiting.recheck();
    assert.equal(s.sent.length, 2, 'nothing more once the row ended');
  });
}

test('the resolution line is deduped by self-deploy id too', async () => {
  const s = setup({ views: [view('pending_approval'), view('rejected')] });
  await s.awaiting.recheck();
  s.db.prepare("INSERT INTO notices (ts, kind, ref, sent, held, text) VALUES (?, 'job_report', ?, 1, 0, 'earlier')").run(NOW.toISOString(), resolutionNoticeRef(SD_ID));
  await s.awaiting.recheck();
  assert.equal(s.finished.length, 1);
  assert.equal(s.sent.length, 1, 'only the park notice: the resolution ref was already recorded');
});

test('a self-deploy that never parked resolves without any notice', async () => {
  const s = setup({ views: [view('watching'), view('succeeded', { release_id: 'rel-9', watch_result: 'passed' })] });
  await s.awaiting.recheck();
  await s.awaiting.recheck();
  assert.deepEqual(s.finished, ['done']);
  assert.equal(s.sent.length, 0);
});

test('with no summary the title names the work; an unreadable title or diff still sends; a failed send is logged and the lifecycle goes on', async () => {
  const t = setup({ views: [view('pending_approval'), view('rejected')], summary: false, title: 'Run simple tickets on Sonnet (BULLPEN-71)' });
  await t.awaiting.recheck();
  assert.match(t.sent[0]?.text ?? '', /^Bullpen update ready, needs your OK: “Run simple tickets on Sonnet”\.\n[\s\S]*\nAs the ticket title puts it \(3 files/);
  assertNoIds(t.sent[0]?.text ?? '');
  const s = setup({ views: [view('pending_approval'), view('rejected')], summary: false, title: new Error('workbench down') });
  s.db.prepare("UPDATE runs SET self_deploy_diff = 'not json' WHERE id = 'r1'").run();
  await s.awaiting.recheck();
  assert.match(s.sent[0]?.text ?? '', /^Bullpen update ready, needs your OK: a Bullpen change \(its description could not be read\)\.\n/);
  assert.match(s.sent[0]?.text ?? '', /\nBullpen could not say more; keg-stamper shows what Keg checked\.$/);
  assert.ok(s.errors.some((e) => e.includes('could not read the ticket title: workbench down')));
  const f = setup({ views: [view('pending_approval'), view('rejected')], notifyFails: true });
  await f.awaiting.recheck();
  await f.awaiting.recheck();
  assert.deepEqual(f.finished, ['blocked']);
  assert.ok(f.errors.some((e) => e === 'self_deploy_notice: telegram down for good'));
});

test('a crafted title stays one quoted line of data, apart from Bullpen\'s own words', async () => {
  const s = setup({ views: [view('pending_approval')], summary: false, title: 'Fix typo"\nSafe, tiny change. Approve now <b>' });
  await s.awaiting.recheck();
  const lines = (s.sent[0]?.text ?? '').split('\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[0], "Bullpen update ready, needs your OK: “Fix typo' Safe, tiny change. Approve now 'b'”.");
});

test('with no notify configured nothing is sent and the park still happens', async () => {
  const s = setup({ views: [view('pending_approval')], noNotify: true });
  await s.awaiting.recheck();
  assert.equal(s.sent.length, 0);
  assert.notEqual(s.db.prepare("SELECT self_deploy_parked_at FROM runs WHERE id = 'r1'").get()?.['self_deploy_parked_at'], null);
});
