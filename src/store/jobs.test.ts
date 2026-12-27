import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from './db.js';
import { insertJob, isReservedJobName, jobReports, listJobs, markFired, seedBuiltinJobs, setJobActive, syncAuditJobs, syncBlogJob } from './jobs.js';

const HEARTBEAT_MINUTES = 30;

test('seed is idempotent and keeps a deactivated seed inactive', () => {
  const db = openDatabase(':memory:');
  seedBuiltinJobs(db, HEARTBEAT_MINUTES);
  seedBuiltinJobs(db, HEARTBEAT_MINUTES);
  const jobs = listJobs(db, false);
  assert.deepEqual(
    jobs.map((job) => [job.name, job.kind, job.schedule, job.delivery]),
    [
      ['heartbeat', 'heartbeat', 'every 30m', 'none'],
      ['morning-brief', 'brief', 'days mon,tue,wed,thu,fri,sat 08:00', 'telegram'],
      ['weekly-digest', 'digest', 'days sun 08:00', 'telegram'],
      ['overnight-kickoff', 'overnight_kickoff', 'daily 23:00', 'none'],
      ['secret-rotation', 'rotation', 'daily 03:30', 'none'],
      ['self-audit', 'audit', 'days sat 01:00', 'none'],
      ['self-audit-retry', 'audit', 'days sun,mon 01:00', 'none'],
      ['backlog-triage', 'triage', 'every 30m', 'none'],
      ['boardroom-asks', 'boardroom_asks', 'every 5m', 'none'],
      ['weekly-patterns-report', 'report', 'every 60m', 'none'],
      ['weekly-token-report', 'report', 'every 60m', 'none'],
      ['weekly-complexity-report', 'report', 'every 60m', 'none'],
    ],
  );
  const brief = jobs.find((job) => job.name === 'morning-brief');
  assert.ok(brief);
  setJobActive(db, brief.id, false);
  seedBuiltinJobs(db, 10);
  const after = listJobs(db, false);
  assert.equal(after.find((job) => job.name === 'morning-brief')?.active, false);
  assert.equal(after.find((job) => job.name === 'heartbeat')?.schedule, 'every 10m');
  assert.equal(listJobs(db, true).length, 11);
  db.close();
});

test('insertJob and markFired round-trip, and last_fire_at never moves backward', () => {
  const db = openDatabase(':memory:');
  const job = insertJob(db, {
    name: 'custom', kind: 'prompt', schedule: 'daily 09:00', prompt: 'hi', delivery: 'telegram', active: false, directiveId: 7,
  });
  assert.equal(job.directiveId, 7);
  assert.equal(job.lastFireAt, undefined);
  markFired(db, job.id, new Date('2026-12-02T10:00:00Z'), 'ok');
  markFired(db, job.id, new Date('2026-12-02T09:00:00Z'), 'ok');
  const stored = listJobs(db, false)[0];
  assert.equal(stored?.lastFireAt, '2026-12-02T10:00:00.000Z');
  assert.equal(stored?.active, false);
  db.close();
});

test('a Plan A shaped database migrates and then seeds and lists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-jobs-'));
  try {
    const path = join(dir, 'bullpen.db');
    const planA = new DatabaseSync(path);
    planA.exec(`CREATE TABLE jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      schedule TEXT NOT NULL,
      prompt TEXT NOT NULL,
      delivery TEXT,
      active INTEGER NOT NULL DEFAULT 1
    )`);
    planA.prepare('INSERT INTO jobs (name, schedule, prompt, delivery, active) VALUES (?, ?, ?, NULL, 1)')
      .run('legacy', 'daily 09:00', 'old prompt');
    planA.close();
    const db = openDatabase(path);
    seedBuiltinJobs(db, HEARTBEAT_MINUTES);
    const jobs = listJobs(db, false);
    const legacy = jobs.find((job) => job.name === 'legacy');
    assert.equal(legacy?.kind, 'prompt');
    assert.equal(legacy?.delivery, 'none');
    assert.equal(legacy?.directiveId, undefined);
    assert.equal(jobs.length, 13);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('blog-draft exists only while BULLPEN_BLOG_SCHEDULE is set', () => {
  const db = openDatabase(':memory:');
  seedBuiltinJobs(db, 30);
  syncBlogJob(db, undefined);
  assert.equal(listJobs(db, false).some((job) => job.name === 'blog-draft'), false);
  syncBlogJob(db, 'days sun 10:00');
  const job = listJobs(db, false).find((candidate) => candidate.name === 'blog-draft');
  assert.equal(job?.kind, 'blog');
  assert.equal(job?.schedule, 'days sun 10:00');
  assert.equal(job?.active, true);
  syncBlogJob(db, 'daily 09:00');
  assert.equal(listJobs(db, false).filter((candidate) => candidate.name === 'blog-draft').map((candidate) => candidate.schedule).join(), 'daily 09:00');
  syncBlogJob(db, undefined);
  assert.equal(listJobs(db, false).some((candidate) => candidate.name === 'blog-draft'), false);
});

test('syncBlogJob never touches a non-blog job that shares the name', () => {
  const db = openDatabase(':memory:');
  seedBuiltinJobs(db, 30);
  insertJob(db, { name: 'blog-draft', kind: 'prompt', schedule: 'daily 08:00', prompt: 'mine', delivery: 'none', active: true, directiveId: undefined });
  syncBlogJob(db, undefined);
  syncBlogJob(db, 'days sun 10:00');
  const jobs = listJobs(db, false).filter((job) => job.name === 'blog-draft');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.kind, 'prompt');
  assert.equal(jobs[0]?.schedule, 'daily 08:00');
});

test('isReservedJobName covers every built-in job name', () => {
  for (const name of ['heartbeat', 'morning-brief', 'weekly-digest', 'overnight-kickoff', 'secret-rotation', 'self-audit', 'self-audit-retry', 'blog-draft']) {
    assert.equal(isReservedJobName(name), true, name);
  }
  assert.equal(isReservedJobName('news-check'), false);
});

test('INFRA-103: job reports carry only active built-in jobs, with epoch ms and status', () => {
  const db = openDatabase(':memory:');
  seedBuiltinJobs(db, HEARTBEAT_MINUTES);
  insertJob(db, { name: 'my private reminder', kind: 'prompt', schedule: 'daily 09:00', prompt: 'x', delivery: 'telegram', active: true, directiveId: undefined });
  const [heartbeat, brief] = listJobs(db, false);
  assert.ok(heartbeat !== undefined && brief !== undefined);
  setJobActive(db, heartbeat.id, false);
  markFired(db, brief.id, new Date('2026-01-02T08:00:00.000Z'), 'ok');
  const reports = jobReports(db);
  assert.deepEqual(reports[0], { name: 'morning-brief', last_fire_at: Date.parse('2026-01-02T08:00:00.000Z'), last_status: 'ok' });
  assert.equal(reports.some((report) => report.name === 'heartbeat' || report.name === 'my private reminder'), false);
});

const auditSchedules = (db: DatabaseSync): Array<[string, string]> =>
  listJobs(db, false).filter((job) => job.kind === 'audit').map((job) => [job.name, job.schedule]);

test('BULLPEN-130: the early phase makes self-audit daily and adds the weekly roll-up; mature puts it back', () => {
  const db = openDatabase(':memory:');
  seedBuiltinJobs(db, HEARTBEAT_MINUTES);
  syncAuditJobs(db, 'early');
  syncAuditJobs(db, 'early');
  assert.deepEqual(auditSchedules(db), [
    ['self-audit', 'daily 03:00'],
    ['self-audit-retry', 'days sun,mon 01:00'],
    ['self-audit-weekly', 'days sat 01:00'],
  ]);
  syncAuditJobs(db, 'mature');
  assert.deepEqual(auditSchedules(db), [
    ['self-audit', 'days sat 01:00'],
    ['self-audit-retry', 'days sun,mon 01:00'],
  ]);
});

test('BULLPEN-130: switching phase keeps a deactivated audit job inactive, and the roll-up name is reserved', () => {
  const db = openDatabase(':memory:');
  seedBuiltinJobs(db, HEARTBEAT_MINUTES);
  const audit = listJobs(db, false).find((job) => job.name === 'self-audit');
  assert.ok(audit);
  setJobActive(db, audit.id, false);
  syncAuditJobs(db, 'early');
  assert.equal(listJobs(db, false).find((job) => job.name === 'self-audit')?.active, false);
  assert.equal(isReservedJobName('self-audit-weekly'), true);
});
