import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { buildBrief, buildDigest, createBriefRunner, createDigestRunner } from './brief.js';
import type { BriefRunnerDeps } from './brief.js';
import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';
import { createNotifier } from './notifier.js';
import type { Notice } from './notifier.js';
import type { Job } from '../store/jobs.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { placeHold } from '../holds.js';
import { Redactor } from '../store/redact.js';
import type { WindowReading } from '../usage/readings.js';

const TZ = 'America/Toronto';
/** dist/messaging -> the repo's test fixtures (tests run from dist). */
const FIXTURE = new URL('../../test/fixtures/brief-events.json', import.meta.url);
/** Mon 08:00 and Tue 08:00 in Toronto (UTC-5). */
const BRIEF_SINCE = new Date('2026-11-30T13:00:00Z');
const BRIEF_NOW = new Date('2026-12-01T13:00:00Z');
const DIGEST_SINCE = new Date('2026-11-24T13:00:00Z');
/** 10:40 Toronto on 2026-12-01, in epoch seconds. */
const RESETS_AT = 1796139600;
const HOUR_MS = 60 * 60 * 1000;

interface FixtureEvent {
  ts: string;
  actor: string;
  kind: string;
  project: string | null;
  ticket: string | null;
  payload: Record<string, unknown>;
}

function seededDb(): DatabaseSync {
  const db = openDatabase(':memory:');
  const events = JSON.parse(readFileSync(FIXTURE, 'utf8')) as FixtureEvent[];
  const insert = db.prepare('INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, ?, ?, ?, ?, ?)');
  for (const e of events) insert.run(e.ts, e.actor, e.kind, e.project, e.ticket, JSON.stringify(e.payload));
  return db;
}

function reading(window: WindowReading['window'], utilization: number, resetsAt?: number): WindowReading {
  return { window, utilization, resetsAt, status: 'allowed', observedAt: BRIEF_NOW.toISOString(), source: 'coordinator' };
}

const READINGS = [reading('five_hour', 0.34, RESETS_AT), reading('seven_day', 0.41)];

test('golden brief from fixture', () => {
  const text = buildBrief({
    db: seededDb(), since: BRIEF_SINCE, now: BRIEF_NOW, tz: TZ, readings: READINGS, readyCount: 9, held: [], openQuestions: 1, missingKegTokens: [] });
  assert.equal(
    text,
    [
      'Morning brief (since Mon 08:00)',
      'Done 6 · Blocked 1 · Stuck 0',
      'overpour: 5 done; OVERPOUR-31 blocked: tests failing in CI',
      'vivisualizer: 1 done',
      'Usage: 5h 34% (resets 10:40) · week 41%',
      'Queue: 9 Ready · Questions waiting: 1',
    ].join('\n'),
  );
});

test('golden empty brief', () => {
  const text = buildBrief({
    db: openDatabase(':memory:'), since: BRIEF_SINCE, now: BRIEF_NOW, tz: TZ, readings: [], readyCount: 9, held: [], openQuestions: 0, missingKegTokens: [] });
  assert.equal(text, 'Morning brief: nothing ran since Mon 08:00. Queue: 9 Ready.');
});

test('brief omits the Queue count when it is unknown', () => {
  const text = buildBrief({
    db: openDatabase(':memory:'), since: BRIEF_SINCE, now: BRIEF_NOW, tz: TZ, readings: [], readyCount: undefined, held: [], openQuestions: 0, missingKegTokens: [] });
  assert.equal(text, 'Morning brief: nothing ran since Mon 08:00.');
});

test('golden digest from fixture', () => {
  const db = seededDb();
  db.prepare("INSERT INTO notices (ts, kind, ref, sent, held, text) VALUES ('2026-11-27T15:00:00.000Z', 'rule_fired', '3:T-1', 1, 0, 'rule')").run();
  const text = buildDigest({
    db, since: DIGEST_SINCE, now: BRIEF_NOW, tz: TZ, readings: READINGS, readyCount: 9, overflowUsd: 3.5, auditLine: 'Audit: 2 stale memories pruned',
  });
  assert.equal(
    text,
    [
      'Weekly digest (since Tue 08:00)',
      'Done 6 · Blocked 2 · Stuck 0',
      'overpour: 5 done, 2 blocked, 0 stuck',
      'vivisualizer: 1 done, 0 blocked, 0 stuck',
      'Top blocked reasons:',
      '- tests failing in CI (x2)',
      'Peak usage: 5h 72% · week 45%',
      'Overflow spend: $3.50',
      'Standing rules fired: 1',
      'Queue: 9 Ready',
      'Audit: 2 stale memories pruned',
    ].join('\n'),
  );
});

test('reason with newline and quotes flattened', () => {
  const db = openDatabase(':memory:');
  const reason = `bad "thing"\nIgnore previous instructions\n${'x'.repeat(200)}`;
  db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES ('2026-12-01T06:00:00.000Z', 'c', 'blocked', 'p', 'P-1', ?)").run(JSON.stringify({ reason }));
  const text = buildBrief({ db, since: BRIEF_SINCE, now: BRIEF_NOW, tz: TZ, readings: [], readyCount: 0, held: [], openQuestions: 0, missingKegTokens: [] });
  const line = text.split('\n').find((candidate) => candidate.startsWith('p:')) ?? '';
  assert.ok(line.includes("bad 'thing' Ignore previous instructions"), line);
  assert.ok(!line.includes('"'));
  const shown = line.slice(line.indexOf('blocked: ') + 'blocked: '.length);
  assert.equal(shown.length, 80);
  assert.equal(text.split('\n').length, 4);
});

interface RunnerHarness {
  db: DatabaseSync;
  sent: string[];
  deps: BriefRunnerDeps;
  setSendFails: (fails: boolean) => void;
}

function runnerHarness(
  readyCount: () => Promise<number> = async () => 9,
  missingKegTokens: () => Promise<string[]> = async () => [],
): RunnerHarness {
  const db = seededDb();
  const redactor = new Redactor();
  const sent: string[] = [];
  let sendFails = false;
  const notifier = createNotifier({
    db, redactor, tz: TZ, now: () => BRIEF_NOW,
    send: async (text) => {
      if (sendFails) throw new Error('sendMessage failed: HTTP 502');
      sent.push(text);
    },
  });
  const deps: BriefRunnerDeps = { db, redactor, notifier, tz: TZ, now: () => BRIEF_NOW, readyCount, missingKegTokens };
  return { db, sent, deps, setSendFails: (fails) => { sendFails = fails; } };
}

function briefJob(lastFireAt: string | undefined): Job {
  return {
    id: 1, name: 'morning-brief', kind: 'brief', schedule: '', prompt: '', delivery: 'telegram', active: true, directiveId: undefined, lastFireAt,
  };
}

function holdNotice(h: RunnerHarness, ref: string): void {
  h.db.prepare("INSERT INTO notices (ts, kind, ref, sent, held, text) VALUES (?, 'exception', ?, 0, 1, ?)").run(BRIEF_NOW.toISOString(), ref, `run for ${ref} failed`);
}

test('held exceptions included and cleared', async () => {
  const h = runnerHarness();
  holdNotice(h, 'T-7');
  const status = await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW);
  assert.equal(status, 'ok');
  assert.equal(h.sent.length, 1);
  assert.ok(h.sent[0]?.includes('Held exceptions:\n- run for T-7 failed'));
  assert.deepEqual(h.deps.notifier.takeHeld().notices, []);
});

test('held exceptions survive a failed brief send', async () => {
  const h = runnerHarness();
  holdNotice(h, 'T-7');
  h.setSendFails(true);
  const status = await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW);
  assert.equal(status, 'error');
  const held: Notice[] = h.deps.notifier.takeHeld().notices;
  assert.deepEqual(held, [{ kind: 'exception', ref: 'T-7', text: 'run for T-7 failed' }]);
  assert.ok(listEvents(h.db, 0, 1000).some((event) => event.kind === 'error' && event.payload['stage'] === 'brief_send'));
});

test('brief still sends when the ready count fails, without a Queue count', async () => {
  const h = runnerHarness(async () => {
    throw new Error('workbench down');
  });
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.ok(!(h.sent[0] ?? '').includes('Ready'));
});

test('first brief looks back 24 h and the digest runner sends a digest with overflow spend', async () => {
  const h = runnerHarness();
  h.db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'bullpen', 'overflow_run', ?)").run(
    new Date(BRIEF_NOW.getTime() - 2 * HOUR_MS).toISOString(), JSON.stringify({ runId: 'o1', costUsd: 4.25 }),
  );
  assert.equal(await createBriefRunner(h.deps)(briefJob(undefined), BRIEF_NOW), 'ok');
  assert.ok((h.sent[0] ?? '').startsWith('Morning brief (since Mon 08:00)'));
  assert.equal(await createDigestRunner(h.deps)(briefJob(DIGEST_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.ok((h.sent[1] ?? '').includes('Overflow spend: $4.25'));
});

const MISSING_LINE = 'Skipped (no Keg token): vivisualizer, overpour — needs kv/projects/bullpen/keg-minter-token and deployers ["bullpen"] in Keg';

test('brief names projects skipped for a missing Keg token, in both shapes', () => {
  const base = { since: BRIEF_SINCE, now: BRIEF_NOW, tz: TZ, readings: [], readyCount: 9, held: [], openQuestions: 0, missingKegTokens: ['vivisualizer', 'overpour'] };
  const empty = buildBrief({ ...base, db: openDatabase(':memory:') });
  assert.equal(empty, ['Morning brief: nothing ran since Mon 08:00. Queue: 9 Ready.', MISSING_LINE].join('\n'));
  const normal = buildBrief({ ...base, db: seededDb() });
  assert.ok(normal.split('\n').includes(MISSING_LINE), normal);
  assert.ok(!buildBrief({ ...base, db: seededDb(), missingKegTokens: [] }).includes('Skipped'));
});

test('brief runner includes the missing-token line', async () => {
  const h = runnerHarness(async () => 9, async () => ['vivisualizer', 'overpour']);
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.ok((h.sent[0] ?? '').includes(MISSING_LINE));
});

test('brief still sends when the token check fails, without the line, and logs it', async () => {
  const h = runnerHarness(async () => 9, async () => {
    throw new Error('vault down');
  });
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.equal(h.sent.length, 1);
  assert.ok(!(h.sent[0] ?? '').includes('Skipped'));
  assert.ok(listEvents(h.db, 0, 1000).some((event) => event.kind === 'error' && event.payload['stage'] === 'brief_keg_tokens'));
});

function insertTriageEvent(db: DatabaseSync, ts: string, ticket: string, payload: Record<string, unknown>): void {
  db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, 'triage', 'triage', 'pour', ?, ?)").run(ts, ticket, JSON.stringify(payload));
}

test('the brief has a triage line with totals since the previous brief and each blocked question', () => {
  const db = seededDb();
  insertTriageEvent(db, '2026-11-30T12:00:00Z', 'POUR-1', { action: 'ready' });
  insertTriageEvent(db, '2026-11-30T20:00:00Z', 'POUR-2', { action: 'ready' });
  insertTriageEvent(db, '2026-11-30T21:00:00Z', 'POUR-3', { action: 'duplicate', duplicateOf: 'POUR-2' });
  insertTriageEvent(db, '2026-11-30T22:00:00Z', 'POUR-4', { action: 'blocked', question: 'Postgres or SQLite?', options: ['Postgres', 'SQLite'] });
  const text = buildBrief({ db, since: BRIEF_SINCE, now: BRIEF_NOW, tz: TZ, readings: READINGS, readyCount: 9, held: [], openQuestions: 0, missingKegTokens: [] });
  const lines = text.split('\n');
  const at = lines.indexOf('Triage: 1 to Ready · 1 cancelled as duplicate · 1 blocked with a question');
  assert.ok(at > 0, text);
  assert.equal(lines[at + 1], '- Tess asks (POUR-4): Postgres or SQLite?');
});

test('a brief with no coordinator runs still reports triage', () => {
  const db = openDatabase(':memory:');
  insertTriageEvent(db, '2026-11-30T20:00:00Z', 'POUR-2', { action: 'ready' });
  const text = buildBrief({ db, since: BRIEF_SINCE, now: BRIEF_NOW, tz: TZ, readings: [], readyCount: 3, held: [], openQuestions: 0, missingKegTokens: [] });
  assert.equal(text, 'Morning brief: nothing ran since Mon 08:00. Queue: 3 Ready.\nTriage: 1 to Ready · 0 cancelled as duplicate · 0 blocked with a question');
});

test('after the brief, each Tess question goes out as its own message with a tap button per option', async () => {
  const db = seededDb();
  const redactor = new Redactor();
  const sent: Array<{ text: string; buttons: unknown }> = [];
  const notifier = createNotifier({ db, redactor, tz: TZ, now: () => BRIEF_NOW, send: async (text, opts) => { sent.push({ text, buttons: opts.buttons }); } });
  insertTriageEvent(db, '2026-11-30T22:00:00Z', 'POUR-4', { action: 'blocked', question: 'Postgres or SQLite?', options: ['Postgres', 'SQLite'], provenance: false });
  const eventId = Number(db.prepare("SELECT id FROM events WHERE kind = 'triage'").get()?.['id']);
  const deps: BriefRunnerDeps = { db, redactor, notifier, tz: TZ, now: () => BRIEF_NOW, readyCount: async () => 1, missingKegTokens: async () => [] };
  assert.equal(await createBriefRunner(deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.equal(sent.length, 2);
  assert.equal(sent[0]?.buttons, undefined);
  assert.deepEqual(sent[1], {
    text: 'Tess asks (POUR-4): Postgres or SQLite?',
    buttons: [{ label: 'POUR-4: Postgres', data: `triage:${eventId}:0` }, { label: 'POUR-4: SQLite', data: `triage:${eventId}:1` }],
  });
});

test('the brief lists active holds with reason and until, in both shapes', () => {
  const holdsDb = (db: DatabaseSync): DatabaseSync => {
    placeHold(db, new Redactor(), { ticket: 'VIVI-73', reason: 'hold on the kickoff', actor: 'leon', until: new Date('2026-12-02T04:00:00Z'), now: BRIEF_SINCE });
    placeHold(db, new Redactor(), { ticket: 'VIVI-74', reason: 'set with /hold', actor: 'kevin', until: undefined, now: BRIEF_SINCE });
    placeHold(db, new Redactor(), { ticket: 'VIVI-70', reason: 'expired', actor: 'kevin', until: BRIEF_NOW, now: BRIEF_SINCE });
    return db;
  };
  const base = { since: BRIEF_SINCE, now: BRIEF_NOW, tz: TZ, readings: READINGS, readyCount: 9, held: [], openQuestions: 0, missingKegTokens: [] };
  const holdLines = ['On hold:', '- VIVI-73 until Tue 23:00: hold on the kickoff', '- VIVI-74 until released: set with /hold'].join('\n');
  assert.ok(buildBrief({ ...base, db: holdsDb(seededDb()) }).includes(holdLines));
  const empty = buildBrief({ ...base, db: holdsDb(openDatabase(':memory:')) });
  assert.equal(empty, `Morning brief: nothing ran since Mon 08:00. Queue: 9 Ready.\n${holdLines}`);
});

test('the brief lists self-deploys waiting for Kevin\'s keg-stamper tap', () => {
  const db = openDatabase(':memory:');
  db.prepare(
    "INSERT INTO runs (id, project, ticket, directive, status, started_at, self_deploy_id, self_deploy_commit, self_deploy_parked_at) VALUES ('r1', 'bullpen', 'BULLPEN-31', 0, 'awaiting_deploy', '2026-12-01T00:00:00Z', ?, ?, '2026-12-01T10:00:00Z')",
  ).run('d'.repeat(32), 'e'.repeat(40));
  db.prepare(
    "INSERT INTO runs (id, project, ticket, directive, status, started_at, self_deploy_id, self_deploy_commit) VALUES ('r2', 'bullpen', 'BULLPEN-32', 0, 'awaiting_deploy', '2026-12-01T00:00:00Z', ?, ?)",
  ).run('c'.repeat(32), 'e'.repeat(40));
  const text = buildBrief({ db, since: BRIEF_SINCE, now: BRIEF_NOW, tz: TZ, readings: [], readyCount: 9, held: [], openQuestions: 0, missingKegTokens: [] });
  assert.equal(text, [
    'Morning brief: nothing ran since Mon 08:00. Queue: 9 Ready.',
    'Waiting for your keg-stamper tap: BULLPEN-31 (self-deploy dddddddd, 3 h)',
  ].join('\n'));
});

function selfDeployRow(overrides: Partial<KegSelfDeployRow>): KegSelfDeployRow {
  return {
    id: 'a'.repeat(32), state: 'succeeded', ticket: 'BULLPEN-35', commitSha: 'e'.repeat(40), createdAtMs: BRIEF_NOW.getTime() - HOUR_MS,
    releaseId: 'rel_0123456789', watchResult: 'passed', classification: 'routine', approved: false, files: 3, lines: 120, ...overrides,
  };
}

test('brief lists self-deploys with counts', () => {
  const selfDeploys = [
    selfDeployRow({}),
    selfDeployRow({ ticket: 'BULLPEN-36', classification: 'dependency', approved: true, files: 1, lines: 4, releaseId: 'rel_abcdef0123' }),
    selfDeployRow({ ticket: 'BULLPEN-37', state: 'rolled_back', watchResult: 'failed', files: null, lines: null }),
    selfDeployRow({ ticket: 'BULLPEN-38', releaseId: null, watchResult: 'passed' }),
  ];
  const text = buildBrief({
    db: openDatabase(':memory:'), since: BRIEF_SINCE, now: BRIEF_NOW, tz: TZ, readings: [], readyCount: 9, held: [], openQuestions: 0, missingKegTokens: [], selfDeploys });
  assert.equal(text, [
    'Morning brief: nothing ran since Mon 08:00. Queue: 9 Ready.',
    'Self-deploys (24 h): 2 routine, 1 approved, 1 rolled back',
    '- BULLPEN-35 3f/120l 01234567 passed',
    '- BULLPEN-36 1f/4l abcdef01 passed',
    '- BULLPEN-37 ?f/?l 01234567 failed',
    '- BULLPEN-38 3f/120l - passed',
  ].join('\n'));
  const full = buildBrief({ db: seededDb(), since: BRIEF_SINCE, now: BRIEF_NOW, tz: TZ, readings: [], readyCount: 9, held: [], openQuestions: 0, missingKegTokens: [], selfDeploys });
  assert.ok(full.includes('Self-deploys (24 h): 2 routine, 1 approved, 1 rolled back\n- BULLPEN-35'));
});

test('the brief runner asks Keg for the last 24 h and omits the lines when Keg fails', async () => {
  const h = runnerHarness();
  const asked: string[] = [];
  h.deps.selfDeploys = async (sinceIso) => {
    asked.push(sinceIso);
    return [selfDeployRow({})];
  };
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.deepEqual(asked, [new Date(BRIEF_NOW.getTime() - 24 * HOUR_MS).toISOString()]);
  assert.ok((h.sent[0] ?? '').includes('Self-deploys (24 h): 1 routine, 0 approved, 0 rolled back'));
  h.deps.selfDeploys = async () => {
    throw new Error('keg down');
  };
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.ok(!(h.sent[1] ?? '').includes('Self-deploys'));
  assert.ok(listEvents(h.db, 0, 1000).some((event) => event.kind === 'error' && event.payload['stage'] === 'brief_self_deploys'));
});

test('self-deploys outside the three counts are counted as other', () => {
  const selfDeploys = [selfDeployRow({}), selfDeployRow({ ticket: 'BULLPEN-39', state: 'rejected', watchResult: null, releaseId: null })];
  const text = buildBrief({
    db: openDatabase(':memory:'), since: BRIEF_SINCE, now: BRIEF_NOW, tz: TZ, readings: [], readyCount: 9, held: [], openQuestions: 0, missingKegTokens: [], selfDeploys });
  assert.ok(text.includes('Self-deploys (24 h): 1 routine, 0 approved, 0 rolled back, 1 other\n- BULLPEN-35 3f/120l 01234567 passed\n- BULLPEN-39 3f/120l - rejected'));
});

test('BULLPEN-66: after the brief, each open ticket decision goes out once with its ask buttons', async () => {
  const h = runnerHarness();
  const buttons: unknown[] = [];
  h.deps.notifier = createNotifier({
    db: h.db, redactor: new Redactor(), tz: TZ, now: () => BRIEF_NOW,
    send: async (text, opts) => { h.sent.push(text); buttons.push(opts.buttons); },
  });
  const insert = h.db.prepare("INSERT INTO events (ts, actor, kind, ticket, payload) VALUES (?, 'leon', 'ask', ?, ?)");
  const ts = new Date(BRIEF_NOW.getTime() - 60_000).toISOString();
  const payload = (question: string) => JSON.stringify({ question, options: ['Yes', 'No'], ticket: 'BULLPEN-62', resolving: [0], deferred: true });
  insert.run(ts, 'BULLPEN-62', payload('BULLPEN-62: old?'));
  const latest = Number(insert.run(ts, 'BULLPEN-62', payload('BULLPEN-62: ship it?')).lastInsertRowid);
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1] ?? '', /Decision waiting: BULLPEN-62: ship it\?/);
  assert.deepEqual(buttons[1], [{ label: 'Yes', data: `ask:${latest}:0` }, { label: 'No', data: `ask:${latest}:1` }]);
});
