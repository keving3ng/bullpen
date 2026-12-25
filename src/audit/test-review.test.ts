import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchProject, WorkbenchProjectStatus } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { createGitRunner } from '../coordinator/git.js';
import { seedDirectiveZero } from '../directives.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { collectTestReview, recordCatalog, renderTestReview, sampledTestsNote, testReviewHasNews } from './test-review.js';
import type { TestReview, TestVerdict } from './test-review.js';

const HOUR = 60 * 60 * 1000;
const END = Date.parse('2026-12-26T06:00:00.000Z');
const FROM = END - 7 * 24 * HOUR;
const iso = (at: number): string => new Date(at).toISOString();
const line = (name: string): string => `test('${name}', () => {\n  assert.ok(work('${name}'));\n});\n`;

interface World {
  db: DatabaseSync;
  dir: string;
  gitDirs: string[];
  commit(at: number, subject: string, files: Record<string, string | undefined>): void;
  suite(project: string, at: number, payload: Record<string, unknown>, ticket?: string): void;
  run(project: string, at: number): void;
  review(statuses: Record<string, WorkbenchProjectStatus> | Error, options?: { from?: number; end?: number; repo?: string }): Promise<TestReview>;
}

function project(name: string, extra: Partial<ProjectConfig> = {}): ProjectConfig {
  return { name, kind: 'code', workbenchProject: name, repo: `https://example.test/${name}.git`, testCommand: ['npm', 'test'], deploy: { kind: 'none' }, ...extra } as ProjectConfig;
}

const PROJECTS = [project('shop'), project('parked'), project('proto-tea', { prototype: 'tea' }), project('notes', { testCommand: [] })];

function world(t: { after(done: () => void): void }): World {
  const db = openDatabase(':memory:');
  seedDirectiveZero(db);
  const redactor = new Redactor();
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-test-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (args: string[], at = FROM): void => {
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd: dir, env: { PATH: process.env['PATH'], HOME: dir, GIT_COMMITTER_DATE: iso(at), GIT_AUTHOR_DATE: iso(at) } });
  };
  git(['init', '--quiet']);
  let runs = 0;
  const gitDirs: string[] = [];
  const event = (kind: string, name: string, ticket: string, at: number, payload: unknown): void => {
    db.prepare('INSERT INTO events (ts, actor, kind, project, ticket, directive, payload) VALUES (?, ?, ?, ?, ?, NULL, ?)').run(iso(at), 'coord', kind, name, ticket, JSON.stringify(payload));
  };
  return {
    db, dir, gitDirs,
    commit(at, subject, files) {
      for (const [path, text] of Object.entries(files)) {
        if (text === undefined) rmSync(join(dir, path));
        else writeFileSync(join(dir, path), text);
      }
      git(['add', '-A']);
      git(['commit', '--quiet', '-m', subject], at);
      git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    },
    suite(name, at, payload, ticket = 'SHOP-1') {
      event('test', name, ticket, at, { command: 'npm test' });
      event('suite_run', name, ticket, at, { full: true, outcome: 'passed', durationMs: 60_000, runner: 'runner-a', shared: false, tests: 10, failing: [], ...payload });
    },
    run(name, at) {
      runs += 1;
      db.prepare("INSERT INTO runs (id, project, ticket, directive, status, claim_token, started_at) VALUES (?, ?, 'X-1', 0, 'done', 't', ?)").run(`run-${runs}`, name, iso(at));
    },
    review(statuses, { from = FROM, end = END, repo = dir } = {}) {
      const listed = async (): Promise<WorkbenchProject[]> => {
        if (statuses instanceof Error) throw statuses;
        return Object.entries(statuses).map(([id, status]) => ({ id, name: id, status }));
      };
      return collectTestReview({
        db, redactor, from: iso(from), end: iso(end),
        sources: { projects: PROJECTS, listProjects: listed, repoOf: (asked) => { gitDirs.push(asked.name); return { git: createGitRunner(), dir: repo }; } },
      });
    },
  };
}

function section(review: TestReview, heading: string, verdicts: TestVerdict[] = []): string[] {
  const text = renderTestReview(review, verdicts).join('\n');
  const found = text.split('\n\n').find((part) => part.startsWith(heading));
  assert.ok(found, `no section ${heading} in:\n${text}`);
  return found.split('\n').slice(1);
}

const ACTIVE = { shop: 'active', parked: 'active', 'proto-tea': 'active', notes: 'active' } as const;

test('BULLPEN-270: missing coverage is said to be missing, and a measured nothing is a zero', async (t) => {
  const w = world(t);
  w.commit(FROM - 30 * 24 * HOUR, 'start', { 'a.test.ts': line('adds') });
  w.run('shop', FROM + HOUR);
  w.suite('shop', FROM + HOUR, {});
  w.run('proto-tea', FROM + HOUR);
  const review = await w.review({ shop: 'active', 'proto-tea': 'active', notes: 'active', parked: 'active' });
  assert.deepEqual(section(review, 'Suite time'), [
    '- shop (runner-a, nothing else running): median 60 s over 1 passing full run; not compared, only 0 earlier like runs',
    '- parked: missing, no run this period', '- proto-tea: missing, no timed passing full run was recorded', '- notes: no test command configured',
  ]);
  assert.deepEqual(section(review, 'Flaky reruns'), ['- shop: 0 flaky reruns in 1 full run', '- proto-tea: missing, no full run with a visible result']);
  assert.deepEqual(section(review, 'Test growth').slice(0, 2), ['- shop: 0 test lines over 0 changes (period before: 0)', '- parked: missing, no run refreshed its copy of main']);
  assert.deepEqual(section(review, 'Sampled changed tests'), ['No test changed on main in the projects that could be read.']);
  assert.match(section(review, 'Test blocks')[0] ?? '', /^None of 0 recorded blocks names BENCH-229\. .* others may be missing\.$/);

  const unread = await w.review(ACTIVE, { repo: join(w.dir, 'absent') });
  assert.match(section(unread, 'Test growth')[0] ?? '', /^- shop: missing, its test changes could not be read$/);
  assert.deepEqual(section(unread, 'Sampled changed tests'), ['Missing: no project\'s test changes could be read.']);
  const failures = w.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'error' AND json_extract(payload, '$.stage') = 'audit test changes'").get();
  assert.equal(failures?.['n'], 2, 'each failed read is logged');
});

test('BULLPEN-270: only runs on the same runner and load are compared, and one far above the usual is flagged for Kevin', async (t) => {
  const w = world(t);
  w.run('shop', FROM + HOUR);
  for (const day of [1, 2, 3]) w.suite('shop', FROM - day * 24 * HOUR, { durationMs: 60_000 });
  for (const day of [1, 2, 3]) w.suite('shop', FROM - day * 24 * HOUR, { durationMs: 10_000, runner: 'runner-b' });
  w.suite('shop', FROM - 40 * 24 * HOUR, { durationMs: 1_000 });
  w.suite('shop', FROM + HOUR, { durationMs: 62_000 });
  w.suite('shop', FROM + 2 * HOUR, { durationMs: 200_000, shared: true });
  const alike = await w.review(ACTIVE);
  assert.deepEqual(section(alike, 'Suite time').slice(0, 2), [
    '- shop (runner-a, nothing else running): median 62 s over 1 passing full run; before, 60 s over 3 like runs',
    '- shop (runner-a, other runs active): median 200 s over 1 passing full run; not compared, only 0 earlier like runs',
  ]);
  assert.deepEqual(section(alike, 'Outliers'), ['None flagged in what could be compared.'], 'a slow run under another load is not an outlier');
  w.suite('shop', FROM + 3 * HOUR, { durationMs: 500_000, outcome: 'failed' });
  w.suite('shop', FROM + 3 * HOUR, { durationMs: 500_000, full: false });
  w.suite('shop', FROM + 4 * HOUR, { durationMs: 180_000 }, 'SHOP-9');
  assert.deepEqual(section(await w.review(ACTIVE), 'Outliers'), ['- shop: 1 suite run much slower than the usual 60 s on the same runner, slowest 180 s (SHOP-9)']);
});

test('BULLPEN-270: a flaky rerun is a pass after a failure with nothing changed; unclear and unseen runs are counted apart', async (t) => {
  const w = world(t);
  w.run('shop', FROM + HOUR);
  w.suite('shop', FROM + HOUR, { afterFailure: { change: 'none', failing: ['SHOP-3: waits for the lock'] } }, 'SHOP-7');
  w.suite('shop', FROM + HOUR, { afterFailure: { change: 'unclear', failing: [] } });
  w.suite('shop', FROM + HOUR, { afterFailure: { change: 'edited', failing: [] } });
  w.suite('shop', FROM + HOUR, { outcome: 'failed', afterFailure: { change: 'none', failing: [] } });
  w.suite('shop', FROM + HOUR, { outcome: 'unknown', durationMs: null });
  w.db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, directive, payload) VALUES (?, 'c', 'test', 'shop', 'SHOP-1', NULL, '{}')").run(iso(FROM + HOUR));
  const review = await w.review(ACTIVE);
  assert.equal(section(review, 'Flaky reruns')[0], '- shop: 1 flaky rerun in 4 full runs, 1 more where it is unclear whether anything changed; missing: 1 full run with no visible result, 1 start with no recorded end');
  assert.deepEqual(section(review, 'Outliers'), ['- shop: the suite failed, then passed with nothing changed (SHOP-7): SHOP-3: waits for the lock']);
});

test('BULLPEN-270: the review samples changed tests with their verdicts, names cut tests and older tests that caught a break, and flags unusual growth', async (t) => {
  const w = world(t);
  const older = line('SHOP-3: refunds once');
  for (let day = 5; day > 0; day -= 1) w.commit(FROM - day * 24 * HOUR, `SHOP-${day}: small`, { [`old${day}.test.ts`]: line(`old behaviour ${day}`) });
  w.commit(FROM - HOUR, 'SHOP-6: more', { 'pay.test.ts': `${older}${line('adds one and one')}${line('keeps totals (SHOP-6)')}`, 'dead.test.ts': line('dead code') });
  w.commit(FROM + HOUR, 'SHOP-7: refunds', {
    'pay.test.ts': `${older}${line('keeps totals')}${line('SHOP-7: refunds partly')}`, 'dead.test.ts': undefined,
    'big.test.ts': `test('big table', () => {\n${'  row();\n'.repeat(400)}});\n`, 'src.ts': line('not a test file'),
  });
  w.run('shop', FROM + HOUR);
  w.suite('shop', FROM + HOUR, { afterFailure: { change: 'edited', failing: ['SHOP-7: refunds partly', 'SHOP-3: refunds once'] } }, 'SHOP-7');
  const review = await w.review(ACTIVE);
  assert.equal(review.kind, 'ok');
  if (review.kind !== 'ok') return;
  assert.deepEqual(review.sample.map(({ name, isNew }) => [name, isNew]).sort(), [['SHOP-7: refunds partly', true], ['big table', true], ['keeps totals', false]]);
  const note = sampledTestsNote(review) ?? '';
  assert.match(note, /<untrusted source="repo">\[\{"id":"T1","project":"shop","ticket":"SHOP-7"/);
  const idOf = (name: string): string => review.sample.find((sampled) => sampled.name === name)?.id ?? '';
  const verdicts: TestVerdict[] = [{ id: idOf('big table'), verdict: 'unnecessary', reason: 'repeats the refund test' }, { id: 'T9', verdict: 'unnecessary', reason: 'not sampled' }];
  const sampled = section(review, 'Sampled changed tests', verdicts);
  assert.equal(sampled[0], '3 of 3 changed tests:');
  assert.ok(sampled.includes('- shop SHOP-7, "big table": looks unnecessary: repeats the refund test') && sampled.includes('- shop SHOP-7, "SHOP-7: refunds partly": not reviewed'), sampled.join('\n'));
  assert.deepEqual(section(review, 'Unnecessary cases caught', verdicts), [
    '- shop SHOP-7: "big table" looks unnecessary, for Kevin to check', '- shop SHOP-7: cut "adds one and one" and kept the rest of its file',
  ]);
  assert.deepEqual(section(review, 'Regressions protected'), ['- shop SHOP-7: "SHOP-3: refunds once"', '- 1 more failing test fixed before shipping, not confirmed as older than the change']);
  assert.deepEqual(section(review, 'Test growth')[0], '- shop: +399 test lines over 1 change (period before: +27)');
  assert.deepEqual(section(review, 'Outliers'), ['- shop: SHOP-7 added 399 test lines, far above the usual 3']);
});

test('BULLPEN-270: projects are matched to the active catalog; held ones are named and never read, and new and reactivated ones are told once', async (t) => {
  const w = world(t);
  w.commit(FROM - HOUR, 'start', { 'a.test.ts': line('adds') });
  for (const name of ['shop', 'parked', 'proto-tea']) w.run(name, FROM + HOUR);
  w.suite('parked', FROM + HOUR, { afterFailure: { change: 'none', failing: [] } });
  w.db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, directive, payload) VALUES (?, 'b', 'blocked', ?, ?, NULL, ?), (?, 'b', 'blocked', ?, ?, NULL, ?), (?, 'b', 'blocked', ?, ?, NULL, ?)").run(
    iso(FROM + HOUR), 'shop', 'SHOP-2', '{"reason":"refused by BENCH-229"}', iso(FROM + HOUR), 'shop', 'SHOP-4', '{"reason":"see BENCH-2290"}', iso(FROM + HOUR), 'parked', 'PARK-1', '{"reason":"BENCH-229"}');
  const first = await w.review({ shop: 'active', parked: 'paused', other: 'active' });
  assert.deepEqual(section(first, 'Projects:'), [
    '- Active and measured: shop', '- On hold, nothing read or sampled: parked (paused)',
    '- No data: proto-tea (not in Workbench\'s catalog), notes (not in Workbench\'s catalog), other (not run by Bullpen)',
    '- First catalog on record: new and reactivated projects are unknown until next week',
  ]);
  assert.deepEqual([...new Set(w.gitDirs)], ['shop']);
  assert.doesNotMatch(renderTestReview(first, []).slice(8).join('\n'), /parked/);
  assert.match(section(first, 'Test blocks')[0] ?? '', /^1 ticket blocked naming BENCH-229, of 2 recorded blocks: SHOP-2\./);
  recordCatalog(w.db, new Redactor(), first, iso(END));
  const later = { from: END, end: END + 7 * 24 * HOUR };
  const next = await w.review({ shop: 'paused', parked: 'active', other: 'active', 'proto-tea': 'active' }, later);
  assert.deepEqual(section(next, 'Projects:').slice(-3), ['- New: proto-tea (prototype)', '- Reactivated: parked', '- Newly on hold: shop']);
  assert.equal(testReviewHasNews(next, []), true);
  recordCatalog(w.db, new Redactor(), next, iso(later.end));
  const same = await w.review({ shop: 'paused', parked: 'active', other: 'active', 'proto-tea': 'active' }, { from: later.end, end: later.end + HOUR });
  assert.equal(testReviewHasNews(same, []), false);

  w.gitDirs.length = 0;
  const unread = await w.review(new Error('workbench down'));
  assert.match(renderTestReview(unread, []).join('\n'), /^### Test value and friction\nMissing, not zero: Workbench's project catalog could not be read/);
  assert.deepEqual(w.gitDirs, [], 'with the holds unknown, no project is read');
});
