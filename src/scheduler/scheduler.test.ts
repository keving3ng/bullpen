import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proposeStandingDirective, setDirectiveActive } from '../directives.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { insertJob, listJobs } from '../store/jobs.js';
import type { Job } from '../store/jobs.js';
import { Redactor } from '../store/redact.js';
import { Scheduler } from './scheduler.js';
import type { JobRunner, JobRunResult } from './scheduler.js';

const TZ = 'America/Toronto';
const BRIEF_FIRE = '2026-12-02T13:00:00.000Z';

function at(iso: string): () => Date {
  return () => new Date(iso);
}

function setup(nowIso: string, runner: JobRunner): { db: ReturnType<typeof openDatabase>; scheduler: Scheduler; clock: { now: Date } } {
  const db = openDatabase(':memory:');
  const clock = { now: new Date(nowIso) };
  const scheduler = new Scheduler({
    db, redactor: new Redactor(), tz: TZ, now: () => clock.now, runners: { brief: runner, prompt: runner },
  });
  return { db, scheduler, clock };
}

function addBrief(db: ReturnType<typeof openDatabase>): Job {
  return insertJob(db, {
    name: 'morning-brief', kind: 'brief', schedule: 'daily 08:00', prompt: '', delivery: 'telegram', active: true, directiveId: undefined,
  });
}

function kinds(db: ReturnType<typeof openDatabase>): string[] {
  return listEvents(db, 0, 100).map((event) => event.kind);
}

test('due job runs once per fire time', async () => {
  const calls: string[] = [];
  const { db, scheduler, clock } = setup('2026-12-02T13:01:00Z', async (job, fireAt) => {
    calls.push(`${job.name}@${fireAt.toISOString()}`);
    return 'ok';
  });
  addBrief(db);
  await scheduler.tick();
  await scheduler.tick();
  clock.now = new Date('2026-12-02T20:00:00Z');
  await scheduler.tick();
  assert.deepEqual(calls, [`morning-brief@${BRIEF_FIRE}`]);
  clock.now = new Date('2026-12-03T13:00:30Z');
  await scheduler.tick();
  assert.equal(calls.length, 2);
  assert.equal(listJobs(db, false)[0]?.lastFireAt, '2026-12-03T13:00:00.000Z');
});

test('missed by 2h runs once on start; missed by 4h logs job_skipped', async () => {
  const calls: string[] = [];
  const runner: JobRunner = async (job) => {
    calls.push(job.name);
    return 'ok';
  };
  const recent = setup('2026-12-02T15:00:00Z', runner);
  addBrief(recent.db);
  await recent.scheduler.tick();
  await recent.scheduler.tick();
  assert.deepEqual(calls, ['morning-brief']);

  const late = setup('2026-12-02T17:00:00Z', runner);
  addBrief(late.db);
  await late.scheduler.tick();
  await late.scheduler.tick();
  assert.deepEqual(calls, ['morning-brief']);
  const skipped = listEvents(late.db, 0, 100).filter((event) => event.kind === 'job_skipped');
  assert.equal(skipped.length, 1);
  assert.deepEqual(skipped[0]?.payload, { job: 'morning-brief', fireAt: BRIEF_FIRE, reason: 'missed' });
  assert.equal(listJobs(late.db, false)[0]?.lastFireAt, BRIEF_FIRE);
});

test('prompt job with inactive directive is skipped', async () => {
  const calls: string[] = [];
  const { db, scheduler, clock } = setup('2026-12-02T13:01:00Z', async (job) => {
    calls.push(job.name);
    return 'ok';
  });
  const redactor = new Redactor();
  const directive = proposeStandingDirective(db, redactor, 'check the news');
  insertJob(db, {
    name: 'news', kind: 'prompt', schedule: 'daily 08:00', prompt: 'news', delivery: 'none', active: true, directiveId: directive.id,
  });
  await scheduler.tick();
  assert.deepEqual(calls, []);
  const skipped = listEvents(db, 0, 100).filter((event) => event.kind === 'job_skipped');
  assert.equal(skipped[0]?.payload['reason'], 'directive_inactive');
  setDirectiveActive(db, directive.id, true);
  clock.now = new Date('2026-12-03T13:01:00Z');
  await scheduler.tick();
  assert.deepEqual(calls, ['news']);
});

test('BULLPEN-756: a prompt job with no approval record runs neither on schedule nor by name', async () => {
  const calls: string[] = [];
  const { db, scheduler } = setup('2026-12-02T13:01:00Z', async (job) => {
    calls.push(job.name);
    return 'ok';
  });
  insertJob(db, {
    name: 'news', kind: 'prompt', schedule: 'daily 08:00', prompt: 'news', delivery: 'none', active: true, directiveId: undefined,
  });
  await scheduler.tick();
  assert.equal(await scheduler.runNow('news'), 'skipped');
  assert.deepEqual(calls, []);
  assert.deepEqual(listEvents(db, 0, 100).map((event) => [event.kind, event.payload['reason']]), [['job_skipped', 'directive_inactive'], ['job_skipped', 'directive_inactive']]);
});

test('overlapping fire skipped', async () => {
  let release: (status: JobRunResult) => void = () => undefined;
  const calls: string[] = [];
  const { db, scheduler, clock } = setup('2026-12-02T13:01:00Z', (job) => {
    calls.push(job.name);
    return new Promise<JobRunResult>((resolve) => {
      release = resolve;
    });
  });
  const job = insertJob(db, {
    name: 'every-5', kind: 'brief', schedule: 'every 5m', prompt: '', delivery: 'none', active: true, directiveId: undefined,
  });
  const first = scheduler.tick();
  assert.deepEqual(calls, ['every-5']);
  await scheduler.tick();
  assert.equal(calls.length, 1, 'same fire time is not started twice');
  clock.now = new Date('2026-12-02T13:06:00Z');
  await scheduler.tick();
  assert.equal(calls.length, 1);
  const skipped = listEvents(db, 0, 100).filter((event) => event.kind === 'job_skipped');
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0]?.payload['reason'], 'still_running');
  release('ok');
  await first;
  assert.equal(listJobs(db, false).find((candidate) => candidate.id === job.id)?.lastFireAt, '2026-12-02T13:05:00.000Z');
  await scheduler.tick();
  assert.equal(calls.length, 1, 'skipped fire is not replayed');
});

test('runner throw → error event, next tick still runs', async () => {
  let attempts = 0;
  const { db, scheduler, clock } = setup('2026-12-02T13:01:00Z', async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('boom');
    return 'ok';
  });
  addBrief(db);
  await scheduler.tick();
  assert.ok(kinds(db).includes('error'));
  const runs = listEvents(db, 0, 100).filter((event) => event.kind === 'job_run');
  assert.deepEqual(runs[0]?.payload, { job: 'morning-brief', status: 'error' });
  clock.now = new Date('2026-12-03T13:01:00Z');
  await scheduler.tick();
  assert.equal(attempts, 2);
});

test('BULLPEN-195: a runner that skips leaves one event, with its reason and no job_run beside it', async () => {
  const { db, scheduler } = setup('2026-12-02T13:01:00Z', async () => ({ skipped: 'stale_usage' }));
  addBrief(db);
  await scheduler.tick();
  assert.deepEqual(listEvents(db, 0, 100).map((event) => [event.kind, event.payload]), [['job_skipped', { job: 'morning-brief', fireAt: BRIEF_FIRE, reason: 'stale_usage' }]]);
  assert.deepEqual([listJobs(db, false)[0]?.lastFireAt, listJobs(db, false)[0]?.lastStatus], [BRIEF_FIRE, 'skipped']);
});

test('runNow runs by name without consuming a fire time; unknown name throws', async () => {
  let calls = 0;
  const { db, scheduler } = setup('2026-12-02T10:00:00Z', async () => {
    calls += 1;
    return 'ok';
  });
  addBrief(db);
  assert.equal(await scheduler.runNow('morning-brief'), 'ok');
  assert.equal(listJobs(db, false)[0]?.lastFireAt, undefined);
  assert.equal(calls, 1);
  await assert.rejects(() => scheduler.runNow('nope'), /Unknown job/);
});

test('run loop ticks and stops on abort', async () => {
  const calls: string[] = [];
  const db = openDatabase(':memory:');
  const scheduler = new Scheduler({
    db, redactor: new Redactor(), tz: TZ, now: at('2026-12-02T13:01:00Z'), tickMs: 5,
    runners: { brief: async (job) => { calls.push(job.name); return 'ok'; } },
  });
  addBrief(db);
  const controller = new AbortController();
  const done = scheduler.run(controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 30));
  controller.abort();
  await done;
  assert.deepEqual(calls, ['morning-brief']);
});

test('BULLPEN-675: every tick runs the minute check, with no job due', async () => {
  let checks = 0;
  const scheduler = new Scheduler({ db: openDatabase(':memory:'), redactor: new Redactor(), tz: TZ, now: at('2026-12-02T12:00:00Z'), runners: {}, everyTick: async () => { checks += 1; } });
  await scheduler.tick();
  await scheduler.tick();
  assert.equal(checks, 2);
});

test('BULLPEN-184: the run loop survives ticks whose failure cannot be written to the database', async (t) => {
  const printed = t.mock.method(console, 'error', () => undefined);
  const db = openDatabase(':memory:');
  const scheduler = new Scheduler({
    db, redactor: new Redactor(), tz: TZ, now: at('2026-12-02T13:01:00Z'), tickMs: 5, runners: {},
  });
  db.close();
  const controller = new AbortController();
  const done = scheduler.run(controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  await done;
  assert.ok(printed.mock.callCount() >= 2, 'every failed tick is printed and the next one still runs');
  assert.match(String(printed.mock.calls[0]?.arguments[0]), /scheduler tick failed: .*not open/);
});

test('lastTickAt is undefined before the first tick and set when a tick starts', async () => {
  let release: () => void = () => undefined;
  const { db, scheduler } = setup('2026-12-02T13:01:00Z', () => new Promise<JobRunResult>((resolve) => {
    release = () => resolve('ok');
  }));
  addBrief(db);
  assert.equal(scheduler.lastTickAt(), undefined);
  const ticking = scheduler.tick();
  assert.equal(scheduler.lastTickAt(), Date.parse('2026-12-02T13:01:00Z'));
  release();
  await ticking;
});

test('an unapproved prompt job logs directive_inactive once, though every fire time is still marked', async () => {
  const { db, scheduler, clock } = setup('2026-12-02T13:01:00Z', async () => 'ok');
  const directive = proposeStandingDirective(db, new Redactor(), 'check the news');
  insertJob(db, {
    name: 'news', kind: 'prompt', schedule: 'daily 08:00', prompt: 'news', delivery: 'none', active: true, directiveId: directive.id,
  });
  await scheduler.tick();
  clock.now = new Date('2026-12-03T13:01:00Z');
  await scheduler.tick();
  assert.equal(listEvents(db, 0, 100).filter((event) => event.kind === 'job_skipped').length, 1);
  assert.equal(listJobs(db, false)[0]?.lastFireAt, '2026-12-03T13:00:00.000Z');
});

test('BULLPEN-736: a restart during a job does not run the slot again and reports it once; the next slot still runs', async () => {
  const db = openDatabase(':memory:');
  const clock = { now: new Date('2026-12-02T13:01:00Z') };
  const calls: string[] = [];
  const reported: string[] = [];
  const boot = (runner: JobRunner): Scheduler => new Scheduler({
    db, redactor: new Redactor(), tz: TZ, now: () => clock.now, runners: { brief: runner },
    onInterrupted: async (job, fireAt) => { reported.push(`${job.name}@${fireAt.toISOString()}`); },
  });
  addBrief(db);
  const cutOff = boot((_job, fireAt) => {
    calls.push(fireAt.toISOString());
    return new Promise<JobRunResult>(() => undefined);
  });
  void cutOff.tick();
  await cutOff.tick();
  assert.deepEqual([calls, reported], [[BRIEF_FIRE], []], 'a job still running in this process is not interrupted');
  assert.equal(listJobs(db, false)[0]?.lastFireAt, undefined, 'a running slot does not count as fired yet');

  const finishing: JobRunner = async (_job, fireAt) => {
    calls.push(fireAt.toISOString());
    return 'ok';
  };
  for (const minute of ['02', '03']) {
    clock.now = new Date(`2026-12-02T13:${minute}:00Z`);
    await boot(finishing).tick();
  }
  assert.deepEqual(calls, [BRIEF_FIRE]);
  assert.deepEqual(reported, [`morning-brief@${BRIEF_FIRE}`]);
  assert.deepEqual(listEvents(db, 0, 100).map((event) => [event.kind, event.payload]), [['job_run', { job: 'morning-brief', status: 'interrupted' }]]);
  assert.deepEqual([listJobs(db, false)[0]?.lastFireAt, listJobs(db, false)[0]?.lastStatus], [BRIEF_FIRE, 'interrupted']);

  clock.now = new Date('2026-12-03T13:01:00Z');
  const next = boot(finishing);
  await next.tick();
  await next.tick();
  assert.deepEqual(calls, [BRIEF_FIRE, '2026-12-03T13:00:00.000Z']);
  assert.equal(reported.length, 1);
  assert.equal(listJobs(db, false)[0]?.lastStatus, 'ok');
});

test('BULLPEN-736: a slot skipped while an earlier one runs does not hide that the restart cut the earlier one off', async () => {
  const { db, scheduler, clock } = setup('2026-12-02T13:01:00Z', () => new Promise<JobRunResult>(() => undefined));
  insertJob(db, {
    name: 'every-5', kind: 'brief', schedule: 'every 5m', prompt: '', delivery: 'none', active: true, directiveId: undefined,
  });
  void scheduler.tick();
  clock.now = new Date('2026-12-02T13:06:00Z');
  await scheduler.tick();
  const reported: string[] = [];
  const restarted = new Scheduler({
    db, redactor: new Redactor(), tz: TZ, now: () => clock.now, runners: { brief: async () => 'ok' },
    onInterrupted: async (_job, fireAt) => { reported.push(fireAt.toISOString()); },
  });
  await restarted.tick();
  assert.deepEqual(reported, ['2026-12-02T13:00:00.000Z']);
  assert.equal(listJobs(db, false)[0]?.lastFireAt, '2026-12-02T13:05:00.000Z');
});

test('BULLPEN-736: a report that cannot be sent is logged, and the other due jobs still run', async () => {
  const { db, clock } = setup('2026-12-02T13:01:00Z', async () => 'ok');
  const boot = (runner: JobRunner): Scheduler => new Scheduler({
    db, redactor: new Redactor(), tz: TZ, now: () => clock.now, runners: { brief: runner, digest: async () => 'ok' },
    onInterrupted: async () => { throw new Error('Telegram is down'); },
  });
  addBrief(db);
  void boot(() => new Promise<JobRunResult>(() => undefined)).tick();
  insertJob(db, { name: 'other', kind: 'digest', schedule: 'daily 08:00', prompt: '', delivery: 'none', active: true, directiveId: undefined });
  await boot(async () => 'ok').tick();
  const events = listEvents(db, 0, 100).map((event) => event.payload);
  assert.ok(events.some((payload) => payload['stage'] === 'job_interrupted' && payload['message'] === 'Telegram is down'), JSON.stringify(events));
  assert.ok(events.some((payload) => payload['job'] === 'other' && payload['status'] === 'ok'), JSON.stringify(events));
});
