import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { EditResult, Notice, NotifyResult } from '../messaging/notifier.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { isReservedJobName, listJobs, syncHousekeepingJobs } from '../store/jobs.js';
import { Redactor } from '../store/redact.js';
import { Housekeeper } from './housekeeper.js';
import { loadTasks } from './load.js';
import { defineTask } from './task.js';
import type { CleanupItem, HousekeepingContext } from './task.js';

const JOB = 'housekeeping-crumbs';

interface Harness {
  housekeeper: Housekeeper;
  /** What the fake task finds. */
  items: CleanupItem[];
  /** Keys the fake task's rule keeps, and keys whose removal fails. */
  kept: Set<string>;
  failing: Set<string>;
  removed: string[];
  notices: Notice[];
  edits: string[];
  flags: { autonomy: boolean; telegramDown: boolean };
  context: HousekeepingContext;
}

function item(key: string, extra: Partial<CleanupItem> = {}): CleanupItem {
  return { key, group: 'site', label: key, ...extra };
}

function setup(): Harness {
  const items: CleanupItem[] = [item('a'), item('b')];
  const kept = new Set<string>();
  const failing = new Set<string>();
  const removed: string[] = [];
  const notices: Notice[] = [];
  const edits: string[] = [];
  const flags = { autonomy: true, telegramDown: false };
  const task = defineTask<CleanupItem>({
    name: 'crumbs', title: 'crumbs', schedule: 'days mon 10:00',
    rules: [{ name: 'is wanted', keeps: (each) => kept.has(each.key) }],
    find: async () => ({ items: [...items], problems: [] }),
    remove: async (each) => {
      if (failing.has(each.key)) throw new Error('stuck');
      removed.push(each.key);
      return undefined;
    },
  });
  const context: HousekeepingContext = {
    db: openDatabase(':memory:'), redactor: new Redactor(), now: () => new Date('2026-12-28T15:00:00Z'), fetch, projects: () => [], githubToken: async () => 'token',
    host: { branchesInUse: async () => [], leftoverWorkDirs: () => [], cleanupLeftoverWorkDirs: async () => [], deleteRemoteBranch: async () => undefined },
  };
  const notifier = {
    notify: async (notice: Notice): Promise<NotifyResult> => {
      if (flags.telegramDown) throw new Error('telegram is down');
      notices.push(notice);
      return 'sent';
    },
    editByRef: async (ref: string): Promise<EditResult[]> => { edits.push(ref); return ['edited']; },
  };
  return { housekeeper: new Housekeeper({ tasks: [task], context, notifier, autonomyAllowed: () => flags.autonomy }), items, kept, failing, removed, notices, edits, flags, context };
}

function button(notice: Notice | undefined, index: number): string {
  return notice?.buttons?.[index]?.data ?? '';
}

test('BULLPEN-212: the first run only lists; Kevin\'s yes deletes exactly that list, and later scheduled runs delete by themselves', async () => {
  const h = setup();
  assert.equal(await h.housekeeper.runJob(JOB), 'ok');
  assert.deepEqual(h.removed, []);
  const [list] = h.notices;
  assert.equal(list?.kind, 'approval_request');
  assert.match(list?.text ?? '', /Nothing has been deleted yet\.\n\nsite \(2\)\n- a\n- b\n\n.*every week without asking again/);

  h.items.push(item('new-since-the-list'));
  await h.housekeeper.tap(button(list, 0));
  assert.deepEqual(h.removed, ['a', 'b']);
  assert.match(h.notices[1]?.text ?? '', /deleted 2\./);

  h.items.splice(0, 2);
  assert.equal(await h.housekeeper.runJob(JOB), 'ok');
  assert.deepEqual(h.removed, ['a', 'b', 'new-since-the-list']);
  assert.equal(h.notices[2]?.kind, 'job_report');
});

test('BULLPEN-212: between the list and Kevin\'s yes, an item a rule now keeps or that is a newer version is left alone', async () => {
  const h = setup();
  h.items.push(item('c@1'));
  await h.housekeeper.runJob(JOB);
  h.kept.add('a');
  h.items[2] = item('c@2');
  await h.housekeeper.tap(button(h.notices[0], 0));
  assert.deepEqual(h.removed, ['b']);
  assert.match(h.notices[1]?.text ?? '', /deleted 1\. Left 2 alone because something about them changed/);
});

test('BULLPEN-212: "Not now", a repeated tap, a replaced list and an unknown button delete nothing, and the task stays a dry run', async () => {
  const h = setup();
  await h.housekeeper.runJob(JOB);
  const first = h.notices[0];
  await h.housekeeper.tap(button(first, 1));
  await h.housekeeper.tap(button(first, 0));
  assert.match(h.notices[2]?.text ?? '', /already answered/);

  await h.housekeeper.runJob(JOB);
  const second = h.notices[3];
  h.items.push(item('c'));
  await h.housekeeper.runJob(JOB);
  assert.deepEqual(h.edits, [second?.ref]);
  await h.housekeeper.tap(button(second, 0));
  assert.match(h.notices[5]?.text ?? '', /newer housekeeping list replaced/);
  await h.housekeeper.tap('hk:999:yes');
  assert.match(h.notices[6]?.text ?? '', /does not match any/);
  assert.deepEqual(h.removed, []);
});

test('BULLPEN-212: an unanswered list is not sent again unchanged, but one Telegram never delivered is; an empty list is not sent', async () => {
  const h = setup();
  h.flags.telegramDown = true;
  await assert.rejects(h.housekeeper.runJob(JOB), /telegram is down/);
  h.flags.telegramDown = false;
  await h.housekeeper.runJob(JOB);
  await h.housekeeper.runJob(JOB);
  assert.equal(h.notices.length, 1);

  const empty = setup();
  empty.items.length = 0;
  assert.equal(await empty.housekeeper.runJob(JOB), 'ok');
  assert.deepEqual(empty.notices, []);
});

test('BULLPEN-212: a paused Bullpen runs nothing, and one failed removal is reported without stopping the rest', async () => {
  const h = setup();
  await h.housekeeper.runJob(JOB);
  await h.housekeeper.tap(button(h.notices[0], 0));
  h.removed.length = 0;
  h.flags.autonomy = false;
  assert.equal(await h.housekeeper.runJob(JOB), 'skipped');
  assert.deepEqual(h.removed, []);
  h.flags.autonomy = true;
  h.failing.add('a');
  assert.equal(await h.housekeeper.runJob(JOB), 'error');
  assert.deepEqual(h.removed, ['b']);
  const problem = listEvents(h.context.db, 0, 100).find((event) => event.kind === 'error');
  assert.deepEqual(problem?.payload['problems'], ['a: stuck']);
});

test('BULLPEN-212: a name Kevin\'s plain-words filter would change is listed by its link', async () => {
  const h = setup();
  h.items.splice(0, 2, item('docs/new-guide', { link: 'https://github.com/kev/site/tree/docs/new-guide' }), item('bullpen/SITE-7', { link: 'https://github.com/kev/site/tree/bullpen/SITE-7' }));
  await h.housekeeper.runJob(JOB);
  assert.match(h.notices[0]?.text ?? '', /\n- https:\/\/github\.com\/kev\/site\/tree\/docs\/new-guide\n- bullpen\/SITE-7\n/);
});

test('BULLPEN-212: a new task needs only its own module: it is found, scheduled and run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-tasks-'));
  try {
    writeFileSync(join(dir, 'dust.mjs'), 'export const task = { name: "dust", title: "dust", schedule: "monthly 1 09:00", plan: async () => ({ removable: [], kept: [], problems: [] }) };');
    const tasks = await loadTasks(dir);
    const { context } = setup();
    syncHousekeepingJobs(context.db, tasks);
    assert.deepEqual(listJobs(context.db, true).map((job) => [job.name, job.kind, job.schedule]), [['housekeeping-dust', 'housekeeping', 'monthly 1 09:00']]);
    assert.ok(isReservedJobName('housekeeping-dust'), 'Leon cannot take the name');
    const housekeeper = new Housekeeper({ tasks, context, notifier: { notify: async () => 'sent', editByRef: async () => [] }, autonomyAllowed: () => true });
    assert.equal(await housekeeper.runJob('housekeeping-dust'), 'ok');
    syncHousekeepingJobs(context.db, []);
    assert.deepEqual(listJobs(context.db, false), [], 'a removed task loses its job');

    writeFileSync(join(dir, 'broken.mjs'), 'export const task = { name: "broken" };');
    await assert.rejects(loadTasks(dir), /broken\.mjs does not export a valid/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BULLPEN-212: Bullpen ships one task, merged-branches, every week', async () => {
  assert.deepEqual((await loadTasks()).map((task) => [task.name, task.schedule]), [['merged-branches', 'days mon 10:00']]);
});
