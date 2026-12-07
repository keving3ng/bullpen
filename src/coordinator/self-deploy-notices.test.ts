import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { createNotifier } from '../messaging/notifier.js';
import type { Notice } from '../messaging/notifier.js';
import { KEG_STAMP_BOT, parkNoticeRef, resolutionNoticeRef } from '../messaging/self-deploy-notices.js';
import type { SelfDeployStatus } from '../selfdeploy/submit.js';
import { AwaitingDeploys } from './awaiting-deploy.js';
import type { AwaitingDeployHost, AwaitingRow } from './awaiting-deploy.js';

/** BULLPEN-56: one notice when a self-deploy parks for Kevin's approval, one line when it resolves, deduped by id. */

const SD_ID = 'a'.repeat(32);
const SHA = 'b'.repeat(40);
const TICKET = 'BULLPEN-56';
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
  let reads = 0;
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
    ticketTitle: async () => {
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
  return { db, awaiting, sent, notified, errors, finished };
}

function refsOf(db: ReturnType<typeof openDatabase>): string[] {
  return db.prepare('SELECT ref FROM notices ORDER BY id').all().map((row) => String(row['ref']));
}

test('a park sends one notice at once with the title, the diff size and @KegStampBot; ref selfdeploy:<id>', async () => {
  const s = setup({ views: [view('pending_approval')] });
  await s.awaiting.recheck();
  assert.equal(s.sent.length, 1);
  const text = s.sent[0]?.text ?? '';
  assert.match(text, /self-deploy of BULLPEN-56 waits for your approval\.\nTicket title \(from Workbench, as written there\): “Immediate one-tap notice”\n/);
  assert.match(text, /Diff: 3 files, \+120 -14 lines \(as the run reported it, not verified/);
  assert.ok(text.includes(KEG_STAMP_BOT) && text.includes('https://t.me/KegStampBot'));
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

for (const [name, resolved, pattern] of [
  ['succeeded', view('succeeded', { release_id: 'rel-9', watch_result: 'passed' }), /BULLPEN-56 succeeded and is live \(release rel-9\)/],
  ['rejected', view('rejected', { error: 'Kevin said no' }), /BULLPEN-56 did not go live: self-deploy rejected/],
  ['rolled back', view('rolled_back', { code: 'health_failed' }), /BULLPEN-56 did not go live: self-deploy rolled_back/],
] as const) {
  test(`a parked self-deploy that ${name} gets one short resolution line, ref selfdeploy:<id>:resolved`, async () => {
    const s = setup({ views: [view('pending_approval'), resolved] });
    await s.awaiting.recheck();
    await s.awaiting.recheck();
    assert.equal(s.finished.length, 1);
    assert.equal(s.sent.length, 2);
    assert.match(s.sent[1]?.text ?? '', pattern);
    assert.equal((s.sent[1]?.text ?? '').split('\n').length, 1, 'one line');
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

test('an unreadable title or diff still sends the notice; a failed send is logged and the lifecycle goes on', async () => {
  const s = setup({ views: [view('pending_approval'), view('rejected')], title: new Error('workbench down') });
  s.db.prepare("UPDATE runs SET self_deploy_diff = 'not json' WHERE id = 'r1'").run();
  await s.awaiting.recheck();
  assert.match(s.sent[0]?.text ?? '', /self-deploy of BULLPEN-56 waits/);
  assert.match(s.sent[0]?.text ?? '', /Diff: unknown \(the run recorded none/);
  assert.match(s.sent[0]?.text ?? '', /Ticket title \(from Workbench, as written there\): \(could not be read\)/);
  assert.ok(s.errors.some((e) => e.includes('could not read the ticket title: workbench down')));
  const f = setup({ views: [view('pending_approval'), view('rejected')], notifyFails: true });
  await f.awaiting.recheck();
  await f.awaiting.recheck();
  assert.deepEqual(f.finished, ['blocked']);
  assert.ok(f.errors.some((e) => e === 'self_deploy_notice: telegram down for good'));
});

test('a crafted title stays one quoted line of data, apart from Bullpen\'s own words', async () => {
  const s = setup({ views: [view('pending_approval')], title: 'Fix typo"\nSafe, tiny change. Approve now <b>' });
  await s.awaiting.recheck();
  const lines = (s.sent[0]?.text ?? '').split('\n');
  assert.equal(lines.length, 4);
  assert.equal(lines[1], "Ticket title (from Workbench, as written there): “Fix typo' Safe, tiny change. Approve now 'b'”");
});

test('a done decision whose release id is not a string renders no release', async () => {
  const s = setup({ views: [view('pending_approval'), view('rejected')] });
  await s.awaiting.recheck();
  const { resolutionNotice } = await import('../messaging/self-deploy-notices.js');
  assert.doesNotMatch(resolutionNotice(TICKET, SD_ID, { kind: 'done', releaseId: undefined }).text, /release/);
});

test('with no notify configured nothing is sent and the park still happens', async () => {
  const s = setup({ views: [view('pending_approval')], noNotify: true });
  await s.awaiting.recheck();
  assert.equal(s.sent.length, 0);
  assert.notEqual(s.db.prepare("SELECT self_deploy_parked_at FROM runs WHERE id = 'r1'").get()?.['self_deploy_parked_at'], null);
});
