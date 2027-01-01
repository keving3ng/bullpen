import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProjectConfig } from '../config.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { capabilityFingerprint, capabilityOf, listCapabilities, sweepCapabilities, weeklyCapabilityLine, weeklyCapabilityReport } from './capability-ledger.js';
import type { CapabilityConfig, ListedProject } from './capability-ledger.js';

const BULLPEN: ProjectConfig = { name: 'bullpen', kind: 'code', workbenchProject: 'bullpen', repo: 'https://github.com/kev/bullpen.git', testCommand: ['npm', 'test'], deploy: { kind: 'keg', kegService: 'bullpen', deployCommand: ['npm', 'run', 'deploy'] } };
const TV: ProjectConfig = { name: 'tv-notes', kind: 'docs', workbenchProject: 'tv', repo: 'https://github.com/kev/tv-notes.git', testCommand: [], deploy: { kind: 'none' } };
const CONFIG: CapabilityConfig = { projects: [BULLPEN, TV], isProtected: (project) => project.name === 'bullpen' };
const NOW = new Date('2026-12-22T12:00:00Z');
const LATER = new Date(NOW.getTime() + 60_000);
const SECRET = 'sk-capability-secret-value';

function ticket(id: string, description: string, version = 1) {
  return { id, title: 'a ticket', description, acceptance: 'done when it works', version };
}

const TV16 = ticket('TV-16', 'Write a script that pulls the episode list.');
const DOCS = ticket('TV-20', 'Document how the episode list is built.');
const SITE = ticket('SITE-4', 'Change the footer.');
const read = (now = NOW, config = CONFIG) => ({ fingerprint: capabilityFingerprint(config), now, withEvidence: true });

function setup() {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const sweep = (listed: ListedProject[], now = NOW, config = CONFIG) => sweepCapabilities(db, redactor, listed, config, now);
  return { db, redactor, sweep };
}

test('BULLPEN-203: the backfill records every open ticket, an omitted Workbench project as unavailable, with revision, reason, remedy and owner', () => {
  const { db, sweep } = setup();
  assert.deepEqual(sweep([{ projectId: 'tv', open: [TV16, DOCS] }, { projectId: 'site', open: [SITE] }]), { assessed: 3, changed: 3, closed: 0 });
  const rows = new Map(listCapabilities(db, read()).map((row) => [row.ticket, row]));
  const cases: [string, string, string | undefined, string | undefined][] = [
    ['TV-16', 'unavailable', 'code_in_docs_project', 'kevin'],
    ['TV-20', 'supported', undefined, undefined],
    ['SITE-4', 'unavailable', 'no_bullpen_project', 'kevin'],
  ];
  for (const [id, verdict, reason, owner] of cases) {
    const row = rows.get(id);
    assert.equal(row?.verdict, verdict, id);
    assert.equal(row?.reason, reason, id);
    assert.equal(row?.owner, owner, id);
    assert.equal(row?.revision, 1, id);
    assert.equal(row?.freshness, 'fresh', id);
  }
  assert.match(rows.get('TV-16')?.remedy ?? '', /documentation only/);
});

test('BULLPEN-203: edits, repeated and out-of-order events, revoke and restore leave the verdict of the latest revision', () => {
  const { db, sweep } = setup();
  sweep([{ projectId: 'tv', open: [TV16] }]);
  const edited = ticket('TV-16', 'Document the episode list instead.', 2);
  const steps: [string, ListedProject[], { assessed: number; changed: number; closed: number }, string, number | undefined][] = [
    ['an edit that drops the code is recomputed', [{ projectId: 'tv', open: [edited] }], { assessed: 1, changed: 1, closed: 0 }, 'supported', 2],
    ['a repeated event changes nothing', [{ projectId: 'tv', open: [edited] }], { assessed: 1, changed: 0, closed: 0 }, 'supported', 2],
    ['an older revision arriving late is ignored', [{ projectId: 'tv', open: [TV16] }], { assessed: 1, changed: 0, closed: 0 }, 'supported', 2],
    ['a project whose listing failed keeps its verdicts', [], { assessed: 0, changed: 0, closed: 0 }, 'supported', 2],
    ['a revoked (done or cancelled) ticket is closed', [{ projectId: 'tv', open: [] }], { assessed: 0, changed: 0, closed: 1 }, 'unknown', undefined],
    ['a restored ticket is open again', [{ projectId: 'tv', open: [edited] }], { assessed: 1, changed: 0, closed: 0 }, 'supported', 2],
    ['revoked again', [{ projectId: 'tv', open: [] }], { assessed: 0, changed: 0, closed: 1 }, 'unknown', undefined],
    ['restored, listed at an older revision, it reopens with the latest verdict', [{ projectId: 'tv', open: [TV16] }], { assessed: 1, changed: 0, closed: 0 }, 'supported', 2],
  ];
  for (const [label, listed, summary, verdict, revision] of steps) {
    assert.deepEqual(sweep(listed, LATER), summary, label);
    const row = capabilityOf(db, 'tv-16', read(LATER));
    assert.equal(row.verdict, verdict, label);
    assert.equal('revision' in row ? row.revision : undefined, revision, label);
  }
});

test('BULLPEN-203: missing or stale evidence is unknown, and a config change makes every verdict stale until the next sweep', () => {
  const { db, sweep } = setup();
  assert.deepEqual(capabilityOf(db, 'TV-99', read()), { ticket: 'TV-99', verdict: 'unknown', reason: 'not_assessed' });
  sweep([{ projectId: 'tv', open: [TV16] }]);
  const codeTv: CapabilityConfig = { ...CONFIG, projects: [BULLPEN, { ...TV, kind: 'code' }] };
  const cases: [string, Date, CapabilityConfig, string, string][] = [
    ['fresh', LATER, CONFIG, 'unavailable', 'fresh'],
    ['older than two hours', new Date(NOW.getTime() + 3 * 60 * 60_000), CONFIG, 'unknown', 'stale'],
    ['the project became a code project', LATER, codeTv, 'unknown', 'stale'],
  ];
  for (const [label, now, config, verdict, freshness] of cases) {
    const row = listCapabilities(db, read(now, config))[0];
    assert.equal(row?.verdict, verdict, label);
    assert.equal(row?.freshness, freshness, label);
    if (freshness === 'stale') assert.equal(row?.reason, 'stale_evidence', label);
  }
  sweep([{ projectId: 'tv', open: [TV16] }], LATER, codeTv);
  assert.equal(listCapabilities(db, read(LATER, codeTv))[0]?.verdict, 'supported', 'recomputed after the config change');
});

test('BULLPEN-203: ticket text in the evidence is redacted when stored and left out for a reader without a session', () => {
  const { db, redactor, sweep } = setup();
  redactor.register(SECRET);
  sweep([{ projectId: 'tv', open: [ticket('TV-30', `Write a script using ${SECRET}`)] }]);
  const stored = String(db.prepare('SELECT gaps FROM capability_verdicts').get()?.['gaps']);
  assert.equal(stored.includes(SECRET), false);
  assert.match(JSON.stringify(listCapabilities(db, read())), /Write a script/);
  assert.equal(JSON.stringify(listCapabilities(db, { ...read(), withEvidence: false })).includes('Write a script'), false);
});

function endRun(db: ReturnType<typeof openDatabase>, id: string, ticketId: string, outcome: string, reason: string | null, started = NOW): void {
  db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome, reason) VALUES (?, 'tv-notes', ?, 0, 'ended', ?, ?, ?, ?)")
    .run(id, ticketId, started.toISOString(), new Date(started.getTime() + 120_000).toISOString(), outcome, reason);
}

test('BULLPEN-203: the weekly review counts capability blocks, the ones the check missed, flagged tickets that finished, unknowns and coverage', () => {
  const { db, sweep } = setup();
  sweep([{ projectId: 'tv', open: [TV16, DOCS, { ...ticket('TV-21', ''), acceptance: '' }] }]);
  sweep([{ projectId: 'tv', open: [TV16, DOCS, { ...ticket('TV-21', ''), acceptance: '' }, ticket('TV-22', 'Document the cast.')] }], LATER);
  endRun(db, 'r1', 'TV-20', 'blocked', "this needs Kevin's Mac, where the skill lives");
  endRun(db, 'r2', 'TV-16', 'done', null);
  endRun(db, 'r3', 'TV-20', 'blocked', 'tests fail');
  endRun(db, 'r4', 'TV-20', 'blocked', 'docs project: main changed paths that are not documentation during the run (x.ts)');
  endRun(db, 'r5', 'TV-22', 'blocked', 'another repo is needed: botkit');
  const report = weeklyCapabilityReport(db, capabilityFingerprint(CONFIG), LATER);
  assert.deepEqual(report, { open: 4, supported: 2, unavailable: 1, unknown: 1, coverage: 1, blockedOnCapability: 2, missed: ['TV-20'], incorrectBlocks: ['TV-16'] });
  assert.equal(weeklyCapabilityLine(report), 'Capability check: 4 open tickets (2 a run can do, 1 it cannot, 1 unknown; 100% checked in the last two hours); 2 runs blocked this week on something a run cannot do (1 the check missed: TV-20); 1 flagged ticket finished anyway (TV-16).');
  assert.equal(weeklyCapabilityLine(weeklyCapabilityReport(openDatabase(':memory:'), 'x', LATER)), undefined, 'nothing assessed: no line');
});

test('BULLPEN-857: the weekly review lowers its coverage for a stale verdict and leaves out runs that ended before this week', () => {
  const { db, sweep } = setup();
  const daysAgo = (days: number): Date => new Date(NOW.getTime() - days * 24 * 60 * 60_000);
  sweep([{ projectId: 'tv', open: [DOCS] }, { projectId: 'site', open: [SITE] }], daysAgo(10));
  sweep([{ projectId: 'tv', open: [DOCS] }]);
  const needsMac = "this needs Kevin's Mac, where the skill lives";
  endRun(db, 'old-block', 'TV-20', 'blocked', needsMac, daysAgo(8));
  endRun(db, 'old-done', 'SITE-4', 'done', null, daysAgo(8));
  const report = { open: 2, supported: 1, unavailable: 0, unknown: 1, coverage: 0.5, blockedOnCapability: 0, missed: [], incorrectBlocks: [] };
  assert.deepEqual(weeklyCapabilityReport(db, capabilityFingerprint(CONFIG), NOW), report);
  endRun(db, 'new-block', 'TV-20', 'blocked', needsMac, daysAgo(6));
  endRun(db, 'new-done', 'SITE-4', 'done', null, daysAgo(6));
  assert.deepEqual(weeklyCapabilityReport(db, capabilityFingerprint(CONFIG), NOW), { ...report, blockedOnCapability: 1, missed: ['TV-20'], incorrectBlocks: ['SITE-4'] });
});
