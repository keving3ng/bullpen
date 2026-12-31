import { test } from 'node:test';
import { runtimeDigestLine } from '../runtime-parts.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { briefDetail, buildBrief, buildDigest, digestDetail, createBriefRunner, createDigestRunner, standingKevinBlocks } from './brief.js';
import type { BriefRunnerDeps } from './brief.js';
import type { Flow } from '../history/flow.js';
import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';
import { createNotifier } from './notifier.js';
import type { Notice } from './notifier.js';
import { latestReport } from '../store/report-details.js';
import { buildReportTools } from '../leon/tools-reports.js';
import type { LeonToolDeps } from '../leon/tool-kit.js';
import { TurnContext } from '../leon/turn-context.js';
import { recordTicketSummary } from '../store/ticket-summaries.js';
import type { Job } from '../store/jobs.js';
import { saveHandoff } from '../store/handoffs.js';
import { openDatabase } from '../store/db.js';
import { dependencyHealth } from '../dependencies/health.js';
import { recordSample } from '../dependencies/samples.js';
import { writeLiveOverride } from '../store/live-overrides.js';
import { appendEvent, listEvents } from '../store/events.js';
import { placeHold } from '../holds.js';
import { Redactor } from '../store/redact.js';
import type { WindowReading } from '../usage/readings.js';
import { recordWithdrawnButton } from './withdrawn-buttons.js';

const TZ = 'America/Toronto';
const FIXTURE = new URL('../../test/fixtures/brief-events.json', import.meta.url);
const BRIEF_SINCE = new Date('2026-11-30T13:00:00Z');
const BRIEF_NOW = new Date('2026-12-01T13:00:00Z');
const DIGEST_SINCE = new Date('2026-11-24T13:00:00Z');
const RESETS_AT = 1796139600;
const HOUR_MS = 60 * 60 * 1000;
const AN_HOUR_LATER = new Date(BRIEF_NOW.getTime() + HOUR_MS);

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

const BASE = { since: BRIEF_SINCE, now: BRIEF_NOW, tz: TZ, readings: READINGS, readyCount: 9, held: [], openQuestions: 0, missingKegTokens: [] };

test('BULLPEN-428: the brief judges the weekly pace by the live sprint override', () => {
  const db = openDatabase(':memory:');
  const readings = [reading('seven_day', 0.8, BRIEF_NOW.getTime() / 1000 + 5 * 24 * 3600)];
  assert.match(briefDetail({ ...BASE, db, readings }), /Pace line for P2 and P3 is 48%/);
  writeLiveOverride(db, 'sprint', { value: 1, setBy: 'kevin', setAt: BRIEF_NOW });
  assert.doesNotMatch(briefDetail({ ...BASE, db, readings }), /Pace line/);
});

test('golden brief from fixture: needs first, then work done, then what is stuck', () => {
  const text = briefDetail({ ...BASE, db: seededDb(), openQuestions: 1 });
  assert.equal(
    text,
    [
      'Morning brief: 1 thing needs you.',
      '- Leon is waiting for your reply to a question.',
      'Done since Mon 08:00:',
      '- overpour: 5 tickets finished.',
      '- vivisualizer: 1 ticket finished.',
      'Stuck:',
      '- overpour: 1 ticket, tests failing.',
    ].join('\n'),
  );
});

test('BULLPEN-258: the morning brief names blocked tickets over the staleness threshold in its trouble line; none when there are none', () => {
  const groups = [{ cause: 'user_input', owner: 'user', missingOwner: false, tickets: ['BULLPEN-1', 'BULLPEN-2'], oldestDays: 5, inconclusive: false, undated: 0, overdue: ['BULLPEN-2'], oldestTicket: 'BULLPEN-1', nextAction: 'Sign in', lastEvidence: 'no login yet' }];
  const withWaits = buildBrief({ ...BASE, db: openDatabase(':memory:'), readings: [], staleWaits: groups });
  assert.match(withWaits, /^Problem: 2 tickets blocked over 3 days or past a check\.$/m);
  const detail = briefDetail({ ...BASE, db: openDatabase(':memory:'), readings: [], staleWaits: groups });
  assert.match(detail, /Long waits:\n- 2 on user_input, owner user; oldest 5 days; BULLPEN-1, BULLPEN-2; check overdue: BULLPEN-2; BULLPEN-1 next: Sign in; last: no login yet/);
  const without = buildBrief({ ...BASE, db: openDatabase(':memory:'), readings: [], staleWaits: [] });
  assert.doesNotMatch(without, /blocked over 3 days/);
});

test('BULLPEN-705: a release wait is not stuck, and tickets count as finished once the release closes them', () => {
  const db = openDatabase(':memory:');
  const insert = db.prepare('INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, ?, ?, ?, ?, ?)');
  const at = new Date(BRIEF_NOW.getTime() - HOUR_MS).toISOString();
  insert.run(at, 'bullpen', 'blocked', 'bullpen', 'BULLPEN-1', JSON.stringify({ reason: 'merged; the release job ships it', cause: 'dependency', shipsOnRelease: true }));
  assert.equal(buildBrief({ ...BASE, db, readings: [] }), 'Yesterday: nothing finished.');
  insert.run(at, 'release', 'deploy', null, null, JSON.stringify({ stage: 'release_live', closed: ['BULLPEN-1', 'BULLPEN-2'] }));
  assert.equal(buildBrief({ ...BASE, db, readings: [] }), 'Yesterday: 2 tickets finished, mostly in bullpen.');
  insert.run(at, 'bullpen', 'blocked', 'bullpen', 'BULLPEN-3', JSON.stringify({ reason: 'says it merged', cause: 'dependency' }));
  assert.match(buildBrief({ ...BASE, db, readings: [] }), /1 ticket stuck/, 'BENCH-441: an unverified merge claim stays stuck');
});

test('BULLPEN-705: serious items lead the problem line, and a usage peak since the last brief is in it', () => {
  const db = seededDb();
  db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, 'bullpen', 'usage', null, null, ?)")
    .run(new Date(BRIEF_NOW.getTime() - HOUR_MS).toISOString(), JSON.stringify({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.97 }));
  const groups = [{ cause: 'custom', owner: 'agent', missingOwner: false, tickets: Array.from({ length: 180 }, (_, index) => `BULLPEN-${index}`), oldestDays: 9, inconclusive: false, undated: 0, overdue: [], oldestTicket: 'BULLPEN-0', nextAction: '', lastEvidence: '' }];
  const text = buildBrief({ ...BASE, db, readings: [], staleWaits: groups, selfDeploys: [selfDeployRow({ state: 'rolled_back' })] });
  assert.match(text, /^Problem: one of Bullpen's own deploys went wrong, usage peaked near its limit, .* and 180 tickets blocked over 3 days or past a check\.$/m);
});

test('BULLPEN-724: the problem line is never cut, however much went wrong at once', () => {
  const db = openDatabase(':memory:');
  const insert = db.prepare('INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, ?, ?, ?, ?, ?)');
  const at = new Date(BRIEF_NOW.getTime() - HOUR_MS).toISOString();
  insert.run(at, 'bullpen', 'blocked', 'bullpen', 'BULLPEN-1', JSON.stringify({ reason: 'the self-check gave up', cause: 'custom' }));
  const staleWaits = [{ cause: 'custom', owner: 'agent', missingOwner: false, tickets: Array.from({ length: 180 }, (_, index) => `BULLPEN-${index}`), oldestDays: 9, inconclusive: false, undated: 0, overdue: [], oldestTicket: 'BULLPEN-0', nextAction: '', lastEvidence: '' }];
  const held = ['one', 'two'].map((text) => ({ kind: 'exception' as const, ref: text, text }));
  const lines = buildBrief({ ...BASE, db, readings: [reading('five_hour', 0.97, RESETS_AT)], held, staleWaits, selfDeploys: [selfDeployRow({ state: 'rolled_back' })] }).split('\n');
  assert.ok(lines.includes("Problem: one of Bullpen's own deploys went wrong, 2 alerts overnight, usage near its limit, 1 ticket stuck (kept failing, so the self-check stopped retrying) and 180 tickets blocked over 3 days or past a check."), lines.join('\n'));
});

test('golden empty brief: one line says nothing needs Kevin', () => {
  const text = briefDetail({ ...BASE, db: openDatabase(':memory:'), readings: [] });
  assert.equal(text, 'Morning brief: nothing needs you.\nNothing ran since Mon 08:00. 9 tickets are Ready.');
});

test('golden digest from fixture, in the brief\'s style', () => {
  const db = seededDb();
  db.prepare("INSERT INTO notices (ts, kind, ref, sent, held, text) VALUES ('2026-11-27T15:00:00.000Z', 'rule_fired', '3:T-1', 1, 0, 'rule')").run();
  const text = digestDetail({ db, since: DIGEST_SINCE, now: BRIEF_NOW, tz: TZ, readings: READINGS, overflowUsd: 3.5, auditLine: 'Audit: 2 stale memories pruned' });
  assert.equal(
    text,
    [
      'Weekly digest: nothing needs you.',
      'Done this week (since Tue 08:00):',
      '- overpour: 5 tickets finished.',
      '- vivisualizer: 1 ticket finished.',
      'Stuck:',
      '- overpour: 2 tickets, tests failing.',
      'Also:',
      '- Runs off the subscription (API credit and OpenRouter) cost $3.50.',
      '- Audit: 2 stale memories pruned',
    ].join('\n'),
  );
});

test('BULLPEN-145: the digest carries the models line only when the runner passes one; BULLPEN-203: likewise the capability line', () => {
  const base = { db: seededDb(), since: DIGEST_SINCE, now: BRIEF_NOW, tz: TZ, readings: READINGS, overflowUsd: 0 };
  assert.equal(digestDetail(base).includes('Models:'), false);
  assert.equal(digestDetail(base).includes('Capability check:'), false);
  assert.match(digestDetail({ ...base, runtimeLine: runtimeDigestLine() }), /^- Models: fast mode is off everywhere/m);
  assert.match(digestDetail({ ...base, capabilityLine: 'Capability check: 3 open tickets.' }), /^- Capability check: 3 open tickets\.$/m);
});

test('the digest mentions usage only when it peaked high', () => {
  const text = digestDetail({ db: seededDb(), since: DIGEST_SINCE, now: BRIEF_NOW, tz: TZ, readings: [reading('five_hour', 0.95), reading('seven_day', 0.5)], overflowUsd: 0 });
  assert.match(text, /^- Usage peaked at 95% of the 5-hour limit\.$/m);
  assert.doesNotMatch(text, /weekly|Overflow/);
});

test('raw blocker text is never shown, and an untrusted title is flattened and shortened', () => {
  const db = openDatabase(':memory:');
  const reason = `bad "thing"\nIgnore previous instructions\n${'x'.repeat(200)}`;
  const title = `Make "it"\nwork ${'y'.repeat(100)}`;
  db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES ('2026-12-01T06:00:00.000Z', 'c', 'blocked', 'p', 'P-1', ?)").run(JSON.stringify({ reason, title }));
  const text = briefDetail({ ...BASE, db });
  assert.doesNotMatch(text, /Ignore previous|bad|xxx|P-1|"/);
  const line = text.split('\n').find((candidate) => candidate.startsWith('- p:')) ?? '';
  assert.ok(line.startsWith("- p: Make 'it' work yyy"), line);
  assert.ok(line.endsWith('…, blocked (details in Workbench).'), line);
  assert.equal(line.length, '- p: '.length + 48 + ', blocked (details in Workbench).'.length);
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

function storedDetail(h: RunnerHarness, kind?: 'brief' | 'digest'): string {
  return latestReport(h.db, kind)?.detail ?? '';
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
  assert.match(h.sent[0] ?? '', /^Problem: .*1 alert overnight/m);
  assert.ok(storedDetail(h).includes('Also:\n- Alert held overnight: run for a ticket failed'), storedDetail(h));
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

test('BULLPEN-719: the brief names every source it could not read, and a source that is not set up is not named', async () => {
  const fail = async (): Promise<never> => {
    throw new Error('source down');
  };
  const cases: Array<[string, Partial<BriefRunnerDeps>, string | undefined]> = [
    ['readyCount', { readyCount: fail }, 'the ready count'],
    ['missingKegTokens', { missingKegTokens: fail }, 'Keg access'],
    ['staleWaits', { staleWaits: fail }, 'long-blocked tickets'],
    ['stuckWork', { stuckWork: async () => ({ items: [], notShown: [], failures: [{ source: 'kept work folders', error: new Error('source down') }] }) }, 'kept work folders'],
    ['selfDeploys', { selfDeploys: fail }, "Bullpen's own deploys"],
    ['quietRestarts', { quietRestarts: fail }, 'service restarts'],
    ['flow', { flow: fail }, 'where work waits'],
    ['flow with no history to give', { flow: async () => undefined }, 'where work waits'],
    ['dependencies', { dependencies: () => { throw new Error('source down'); } }, 'dependency health'],
    ['nothing fails, optional sources not set up', {}, undefined],
  ];
  for (const [name, broken, unread] of cases) {
    const h = runnerHarness();
    assert.equal(await createBriefRunner({ ...h.deps, ...broken })(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok', name);
    const text = h.sent[0] ?? '';
    if (unread === undefined) {
      assert.doesNotMatch(text, /Could not check/, name);
      continue;
    }
    assert.match(text, /^Could not check: .+\.$/m, name);
    assert.ok(text.split('\n').includes(`Could not check: ${unread}.`), `${name}\n${text}`);
    assert.ok(storedDetail(h).split('\n').includes(`Could not check: ${unread}.`), `${name}\n${storedDetail(h)}`);
  }
});

test('BULLPEN-763: the brief has one line for work stuck over a day, and its details name the tickets', async () => {
  const since = (days: number): string => new Date(BRIEF_NOW.getTime() - days * 24 * HOUR_MS).toISOString();
  const h = runnerHarness();
  h.db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, 'c', 'done', 'overpour', 'POUR-9', ?)").run(since(4), JSON.stringify({ title: 'Bigger pour button' }));
  const stuckWork = async (): ReturnType<NonNullable<BriefRunnerDeps['stuckWork']>> => ({
    items: [{ kind: 'pull_request', ticket: 'POUR-9', since: since(3.5) }, { kind: 'pull_request', ticket: 'POUR-10', since: since(2) }, { kind: 'release', since: since(1.5) }],
    notShown: [], failures: [],
  });
  assert.equal(await createBriefRunner({ ...h.deps, stuckWork })(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  const line = 'Stuck over a day: 2 pull requests not merged and 1 update of Bullpen itself put off (oldest 3 days).';
  assert.deepEqual((h.sent[0] ?? '').split('\n').filter((each) => each.startsWith('Stuck')), [line], h.sent[0]);
  assert.ok(storedDetail(h).includes('Stuck over a day:\n- 2 pull requests not merged: Bigger pour button and POUR-10; oldest 3 days.\n- 1 update of Bullpen itself put off; oldest 1 day.'), storedDetail(h));
  const calm = runnerHarness();
  await createBriefRunner({ ...calm.deps, stuckWork: async () => ({ items: [], notShown: [{ kind: 'unsent', since: since(3) }, { kind: 'unsent', since: since(5) }], failures: [] }) })(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW);
  assert.doesNotMatch(calm.sent[0] ?? '', /Stuck over a day|not sent/);
  const logged = listEvents(calm.db, 0, 1000).filter((event) => event.payload['stage'] === 'brief_not_sent_yet').map(({ payload }) => [payload['count'], payload['oldest']]);
  assert.deepEqual(logged, [[2, since(5)]], 'BULLPEN-791: what is not shown yet is logged');
});

test('brief still sends when the ready count fails, without a Ready count, and logs it', async () => {
  const h = runnerHarness(async () => {
    throw new Error('workbench down');
  });
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.ok(!storedDetail(h).includes('Ready'), storedDetail(h));
  assert.ok(listEvents(h.db, 0, 1000).some((event) => event.kind === 'error' && event.payload['stage'] === 'brief_ready_count'));
});

test('first brief looks back 24 h and the digest runner sends a digest with overflow spend', async () => {
  const h = runnerHarness();
  h.db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'bullpen', 'overflow_run', ?)").run(
    new Date(BRIEF_NOW.getTime() - 2 * HOUR_MS).toISOString(), JSON.stringify({ runId: 'o1', costUsd: 4.25 }),
  );
  assert.equal(await createBriefRunner(h.deps)(briefJob(undefined), BRIEF_NOW), 'ok');
  assert.ok(storedDetail(h, 'brief').startsWith('Morning brief: nothing needs you.\nDone since Mon 08:00:'), storedDetail(h, 'brief'));
  assert.equal(await createDigestRunner(h.deps)(briefJob(DIGEST_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.match(h.sent[1] ?? '', /^Backup billing \(API credit and OpenRouter\) cost \$4\.25\.$/m);
  assert.ok(storedDetail(h, 'digest').includes('Runs off the subscription (API credit and OpenRouter) cost $4.25.'), storedDetail(h, 'digest'));
});

const MISSING_LINE = '- vivisualizer and overpour: their deploys are skipped because Bullpen has no Keg token. Add the secret keg-minter-token to Bullpen\'s vault and list ["bullpen"] as a deployer in Keg.';

test('brief names projects skipped for a missing Keg token as something Kevin must fix', () => {
  const base = { ...BASE, missingKegTokens: ['vivisualizer', 'overpour'] };
  const empty = briefDetail({ ...base, db: openDatabase(':memory:') });
  assert.equal(empty, ['Morning brief: 1 thing needs you.', MISSING_LINE, 'Nothing ran since Mon 08:00. 9 tickets are Ready.'].join('\n'));
  const normal = briefDetail({ ...base, db: seededDb() });
  assert.equal(normal.split('\n')[1], MISSING_LINE, normal);
  assert.ok(!briefDetail({ ...base, db: seededDb(), missingKegTokens: [] }).includes('Keg token'));
});

test('brief runner includes the missing-token line', async () => {
  const h = runnerHarness(async () => 9, async () => ['vivisualizer', 'overpour']);
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.match(h.sent[0] ?? '', /^Waiting for you: a Keg token for .+\.$/m);
  assert.ok(storedDetail(h).includes(MISSING_LINE), storedDetail(h));
});

test('brief still sends when the token check fails, says it could not check, and logs it', async () => {
  const h = runnerHarness(async () => 9, async () => {
    throw new Error('vault down');
  });
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0] ?? '', /^Could not check: Keg access\.$/m);
  assert.ok(listEvents(h.db, 0, 1000).some((event) => event.kind === 'error' && event.payload['stage'] === 'brief_keg_tokens'));
});

function insertTriageEvent(db: DatabaseSync, ts: string, ticket: string, payload: Record<string, unknown>): void {
  db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, 'triage', 'triage', 'pour', ?, ?)").run(ts, ticket, JSON.stringify(payload));
}

test('the brief counts Tess\'s questions as needing Kevin and leaves out triage totals', () => {
  const db = seededDb();
  insertTriageEvent(db, '2026-11-30T12:00:00Z', 'POUR-1', { action: 'ready' });
  insertTriageEvent(db, '2026-11-30T20:00:00Z', 'POUR-2', { action: 'ready' });
  insertTriageEvent(db, '2026-11-30T21:00:00Z', 'POUR-3', { action: 'duplicate', duplicateOf: 'POUR-2' });
  insertTriageEvent(db, '2026-11-30T22:00:00Z', 'POUR-4', { action: 'blocked', question: 'Postgres or SQLite?', recommended: { option: 'Postgres', reason: 'Reason.' }, options: ['Postgres', 'SQLite'] });
  const text = briefDetail({ ...BASE, db });
  const lines = text.split('\n');
  assert.deepEqual(lines.slice(0, 2), ['Morning brief: 1 thing needs you.', '- Answer Tess\'s question about a new ticket; it is sent below.']);
  assert.doesNotMatch(text, /Triage|POUR-|Postgres/);
});

test('a brief with no coordinator runs and only routine triage says nothing needs Kevin', () => {
  const db = openDatabase(':memory:');
  insertTriageEvent(db, '2026-11-30T20:00:00Z', 'POUR-2', { action: 'ready' });
  const text = briefDetail({ ...BASE, db, readings: [], readyCount: 3 });
  assert.equal(text, 'Morning brief: nothing needs you.\nNothing ran since Mon 08:00. 3 tickets are Ready.');
});

test('after the brief, each Tess question goes out as its own message with a tap button per option', async () => {
  const db = seededDb();
  const redactor = new Redactor();
  const sent: Array<{ text: string; buttons: unknown }> = [];
  const notifier = createNotifier({ db, redactor, tz: TZ, now: () => BRIEF_NOW, send: async (text, opts) => { sent.push({ text, buttons: opts.buttons }); } });
  insertTriageEvent(db, '2026-11-30T22:00:00Z', 'POUR-4', { action: 'blocked', question: 'Postgres or SQLite?', recommended: { option: 'Postgres', reason: 'Reason.' }, options: ['Postgres', 'SQLite'], provenance: false });
  const eventId = Number(db.prepare("SELECT id FROM events WHERE kind = 'triage'").get()?.['id']);
  const deps: BriefRunnerDeps = { db, redactor, notifier, tz: TZ, now: () => BRIEF_NOW, readyCount: async () => 1, missingKegTokens: async () => [] };
  assert.equal(await createBriefRunner(deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.equal(sent.length, 2);
  assert.equal(sent[0]?.buttons, undefined);
  assert.deepEqual(sent[1], {
    text: 'POUR-4\n\nPostgres or SQLite?\nI recommend Postgres. Reason.',
    buttons: [{ label: 'POUR-4: Postgres (recommended)', data: `triage:${eventId}:0` }, { label: 'POUR-4: SQLite', data: `triage:${eventId}:1` }],
  });
});

test('a ticket with two open questions gets one question to Kevin, and an unchanged question is not shown again', async () => {
  const db = seededDb();
  const redactor = new Redactor();
  const sent: string[] = [];
  const notifier = createNotifier({ db, redactor, tz: TZ, now: () => BRIEF_NOW, send: async (text) => { sent.push(text); } });
  insertTriageEvent(db, '2026-11-30T21:00:00Z', 'POUR-4', { action: 'blocked', question: 'Postgres or SQLite?', recommended: { option: 'Postgres', reason: 'Reason.' }, options: ['Postgres', 'SQLite'], provenance: false });
  insertTriageEvent(db, '2026-11-30T22:00:00Z', 'POUR-4', { action: 'blocked', question: 'Use Postgres 16?', recommended: { option: 'Yes', reason: 'Reason.' }, options: ['Yes', 'No'], provenance: false });
  const deps: BriefRunnerDeps = { db, redactor, notifier, tz: TZ, now: () => BRIEF_NOW, readyCount: async () => 1, missingKegTokens: async () => [] };
  await createBriefRunner(deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW);
  assert.equal(sent.filter((text) => text.startsWith('POUR-4\n')).length, 1, 'one question per ticket: the latest');
  assert.ok(sent.some((text) => text.includes('Use Postgres 16?')));
  await createBriefRunner(deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW);
  assert.equal(sent.filter((text) => text.startsWith('POUR-4\n')).length, 1, 'an unchanged question is shown once');
});

test('a question the agent decides (to_kevin false) is never put to Kevin', async () => {
  const db = seededDb();
  const redactor = new Redactor();
  const sent: string[] = [];
  const notifier = createNotifier({ db, redactor, tz: TZ, now: () => BRIEF_NOW, send: async (text) => { sent.push(text); } });
  insertTriageEvent(db, '2026-11-30T22:00:00Z', 'POUR-4', { action: 'blocked', question: 'Use CSV?', recommended: { option: 'Yes', reason: 'Reason.' }, options: ['Yes', 'No'], provenance: false, toKevin: false });
  const deps: BriefRunnerDeps = { db, redactor, notifier, tz: TZ, now: () => BRIEF_NOW, readyCount: async () => 1, missingKegTokens: async () => [] };
  await createBriefRunner(deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW);
  assert.equal(sent.some((text) => text.includes('I recommend')), false);
});

test('BULLPEN-452: a withdrawn question is not sent again by the brief, and a question stored before recommendations is still asked', async () => {
  const db = seededDb();
  const redactor = new Redactor();
  const sent: string[] = [];
  const notifier = createNotifier({ db, redactor, tz: TZ, now: () => BRIEF_NOW, send: async (text) => { sent.push(text); } });
  insertTriageEvent(db, '2026-11-30T21:00:00Z', 'POUR-4', { action: 'blocked', question: 'Withdrawn one?', options: ['Yes', 'No'], provenance: false });
  insertTriageEvent(db, '2026-11-30T22:00:00Z', 'POUR-5', { action: 'blocked', question: 'Old stored one?', options: ['Yes', 'No'], provenance: false });
  const withdrawn = Number(db.prepare("SELECT id FROM events WHERE kind = 'triage' AND ticket = 'POUR-4'").get()?.['id']);
  recordWithdrawnButton(db, redactor, `triage:${withdrawn}:0`);
  const deps: BriefRunnerDeps = { db, redactor, notifier, tz: TZ, now: () => BRIEF_NOW, readyCount: async () => 1, missingKegTokens: async () => [] };
  await createBriefRunner(deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW);
  assert.equal(sent.some((text) => text.includes('Withdrawn one?')), false);
  assert.ok(sent.some((text) => text.endsWith('Old stored one?')), sent.join('\n---\n'));
});

test('a question that was held (not delivered) is not marked shown: the next brief asks again', async () => {
  const db = seededDb();
  const redactor = new Redactor();
  const asked: string[] = [];
  const real = createNotifier({ db, redactor, tz: TZ, now: () => BRIEF_NOW, send: async () => undefined });
  const held = { ...real, notify: async (notice: { text: string }) => { asked.push(notice.text); return 'held' as const; } };
  insertTriageEvent(db, '2026-11-30T22:00:00Z', 'POUR-4', { action: 'blocked', question: 'Postgres or SQLite?', recommended: { option: 'Postgres', reason: 'Reason.' }, options: ['Postgres', 'SQLite'], provenance: false });
  const deps: BriefRunnerDeps = { db, redactor, notifier: held as BriefRunnerDeps['notifier'], tz: TZ, now: () => BRIEF_NOW, readyCount: async () => 1, missingKegTokens: async () => [] };
  await createBriefRunner(deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW);
  const later = new Date(BRIEF_NOW.getTime() + 24 * 60 * 60 * 1000);
  await createBriefRunner({ ...deps, now: () => later })(briefJob(BRIEF_SINCE.toISOString()), later);
  assert.equal(asked.filter((text) => text.startsWith('Postgres or SQLite?')).length, 2, 'held questions are asked again');
});

const TUE_BRIEF_FIRE = new Date('2026-12-01T13:00:00Z');
const TUE_LATE_RUN = new Date('2026-12-01T15:00:00Z');
const WED_BRIEF_FIRE = new Date('2026-12-02T13:00:00Z');

function tessQuestionHarness(): { db: DatabaseSync; sent: string[]; runAt: (now: Date) => BriefRunnerDeps } {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const sent: string[] = [];
  insertTriageEvent(db, '2026-12-01T14:00:00Z', 'POUR-4', { action: 'blocked', question: 'Postgres or SQLite?', recommended: { option: 'Postgres', reason: 'Reason.' }, options: ['Postgres', 'SQLite'], provenance: false });
  const runAt = (now: Date): BriefRunnerDeps => ({
    db, redactor, tz: TZ, now: () => now, readyCount: async () => 1, missingKegTokens: async () => [],
    notifier: createNotifier({ db, redactor, tz: TZ, now: () => now, send: async (text) => { sent.push(text); } }),
  });
  return { db, sent, runAt };
}

function tessAsks(sent: readonly string[]): number {
  return sent.filter((text) => text.includes('I recommend')).length;
}

test('LEON-NOTICE-1: a brief that ran late does not send its Tess questions again in the next brief', async () => {
  const h = tessQuestionHarness();
  assert.equal(await createBriefRunner(h.runAt(TUE_LATE_RUN))(briefJob(BRIEF_SINCE.toISOString()), TUE_BRIEF_FIRE), 'ok');
  assert.equal(await createBriefRunner(h.runAt(WED_BRIEF_FIRE))(briefJob(TUE_BRIEF_FIRE.toISOString()), WED_BRIEF_FIRE), 'ok');
  assert.equal(tessAsks(h.sent), 1, h.sent.join('\n---\n'));
});

test('LEON-NOTICE-2: a brief re-run for the same fire time after a restart sends nothing again', async () => {
  const h = tessQuestionHarness();
  const restarted = new Date(TUE_LATE_RUN.getTime() + 60_000);
  assert.equal(await createBriefRunner(h.runAt(TUE_LATE_RUN))(briefJob(BRIEF_SINCE.toISOString()), TUE_BRIEF_FIRE), 'ok');
  const sentBefore = h.sent.length;
  assert.equal(await createBriefRunner(h.runAt(restarted))(briefJob(BRIEF_SINCE.toISOString()), TUE_BRIEF_FIRE), 'ok');
  assert.equal(h.sent.length, sentBefore, h.sent.join('\n---\n'));
});

test('LEON-NOTICE-3: a brief report stamped ahead by a fast clock does not silence the next brief', async () => {
  const h = tessQuestionHarness();
  h.db.prepare("INSERT INTO report_details (kind, at, summary, detail) VALUES ('brief', '2026-12-05T13:00:00Z', 's', 'd')").run();
  assert.equal(await createBriefRunner(h.runAt(WED_BRIEF_FIRE))(briefJob(TUE_BRIEF_FIRE.toISOString()), WED_BRIEF_FIRE), 'ok');
  assert.equal(h.sent.length, 2, h.sent.join('\n---\n'));
});

test('LEON-NOTICE-4: a brief cut off before its Tess question went out sends it on the restart', async () => {
  const h = tessQuestionHarness();
  const cutOff: BriefRunnerDeps = {
    ...h.runAt(TUE_LATE_RUN),
    notifier: createNotifier({ db: h.db, redactor: new Redactor(), tz: TZ, now: () => TUE_LATE_RUN, send: (text) => (text.includes('I recommend') ? new Promise(() => {}) : Promise.resolve()) }),
  };
  void createBriefRunner(cutOff)(briefJob(BRIEF_SINCE.toISOString()), TUE_BRIEF_FIRE);
  await new Promise((resolve) => setImmediate(resolve));
  const restarted = new Date(TUE_LATE_RUN.getTime() + 60_000);
  assert.equal(await createBriefRunner(h.runAt(restarted))(briefJob(BRIEF_SINCE.toISOString()), TUE_BRIEF_FIRE), 'ok');
  assert.equal(tessAsks(h.sent), 1, h.sent.join('\n---\n'));
});

const THU_BRIEF_FIRE = new Date('2026-12-03T13:00:00Z');

test('LEON-NOTICE-8: after a skipped brief, the next brief covers the missed day once, and the brief after it does not repeat it', async () => {
  const h = tessQuestionHarness();
  h.db.prepare("INSERT INTO report_details (kind, at, summary, detail) VALUES ('brief', ?, 's', 'd')").run(BRIEF_SINCE.toISOString());
  const insert = h.db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, 'bullpen', ?, 'pour', 'POUR-9', ?)");
  insert.run('2026-11-30T19:00:00Z', 'run_start', '{}');
  insert.run('2026-11-30T20:00:00Z', 'done', JSON.stringify({ title: 'Missed day work' }));
  insertTriageEvent(h.db, '2026-11-30T21:00:00Z', 'POUR-5', { action: 'blocked', question: 'Monday question?', recommended: { option: 'Yes', reason: 'Reason.' }, options: ['Yes', 'No'], provenance: false });
  const mondayAsks = (): number => h.sent.filter((text) => text.includes('Monday question?')).length;
  assert.equal(await createBriefRunner(h.runAt(WED_BRIEF_FIRE))(briefJob(TUE_BRIEF_FIRE.toISOString()), WED_BRIEF_FIRE), 'ok');
  assert.equal(latestReport(h.db, 'brief')?.detail.split('Missed day work').length, 2, latestReport(h.db, 'brief')?.detail);
  assert.equal(mondayAsks(), 1, h.sent.join('\n---\n'));
  assert.equal(await createBriefRunner(h.runAt(THU_BRIEF_FIRE))(briefJob(WED_BRIEF_FIRE.toISOString()), THU_BRIEF_FIRE), 'ok');
  assert.doesNotMatch(latestReport(h.db, 'brief')?.detail ?? '', /Missed day work/);
  assert.equal(mondayAsks(), 1, h.sent.join('\n---\n'));
});

test('LEON-NOTICE-10: after a skipped weekly digest, the next digest covers the missed week once, and the digest after it does not repeat it', async () => {
  const h = tessQuestionHarness();
  const lastDigest = new Date('2026-11-17T13:00:00Z');
  const skippedFire = new Date('2026-11-24T13:00:00Z');
  const nextFire = new Date('2026-12-01T13:00:00Z');
  const weekAfter = new Date('2026-12-08T13:00:00Z');
  const digestJob = (lastFireAt: Date): Job => ({ ...briefJob(lastFireAt.toISOString()), kind: 'digest' });
  h.db.prepare("INSERT INTO report_details (kind, at, summary, detail) VALUES ('digest', ?, 's', 'd')").run(lastDigest.toISOString());
  const insert = h.db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, 'bullpen', ?, 'pour', 'POUR-9', ?)");
  insert.run('2026-11-20T19:00:00Z', 'run_start', '{}');
  insert.run('2026-11-20T20:00:00Z', 'done', JSON.stringify({ title: 'Missed week work' }));
  assert.equal(await createDigestRunner(h.runAt(nextFire))(digestJob(skippedFire), nextFire), 'ok');
  assert.equal(latestReport(h.db, 'digest')?.detail.split('Missed week work').length, 2, latestReport(h.db, 'digest')?.detail);
  assert.equal(await createDigestRunner(h.runAt(weekAfter))(digestJob(nextFire), weekAfter), 'ok');
  assert.doesNotMatch(latestReport(h.db, 'digest')?.detail ?? '', /Missed week work/);
});

test('BULLPEN-358: a failed stale-waits read is named in the brief, and is logged', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const sent: Array<{ text: string }> = [];
  const notifier = createNotifier({ db, redactor, tz: TZ, now: () => BRIEF_NOW, send: async (text) => { sent.push({ text }); } });
  const deps: BriefRunnerDeps = {
    db, redactor, notifier, tz: TZ, now: () => BRIEF_NOW, readyCount: async () => 1, missingKegTokens: async () => [],
    staleWaits: async () => { throw new Error('workbench read failed'); },
  };
  assert.equal(await createBriefRunner(deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.equal(sent.length, 1, 'the brief still goes out');
  assert.match(sent[0]?.text ?? '', /^Could not check: long-blocked tickets\.$/m);
  assert.equal(listEvents(db, 0, 50).find((entry) => entry.payload['stage'] === 'brief_stale_waits')?.payload['message'], 'workbench read failed');
});

test('BULLPEN-267: the brief and digest details show where work waits; a failed read drops that section, is named in both messages, and is logged', async () => {
  const flow: Flow = {
    now: { queued: 3, active: 1, implemented_verified: 0, waiting_for_release: 5, live: 0, external: 2 },
    windows: [{
      days: 7, from: '2026-11-24T13:00:00.000Z', to: BRIEF_NOW.toISOString(),
      entered: { queued: 6, active: 4, implemented_verified: 1, waiting_for_release: 3, live: 2, external: 1 },
      implementation_hours: { value: 2.5, known: 4, tickets: 5 },
      release_wait_hours: { value: 'unknown', known: 0, tickets: 2 },
    }],
  };
  const expected = [
    'Where work waits:',
    '- Now: 3 queued, 1 active, 5 waiting for release, 2 outside waits (blocked on Kevin, someone else or another ticket, or in his review).',
    '- Last 7 days, tickets that reached each stage: 6 queued, 4 active, 1 implemented and verified (no release on record), 3 waiting for release, '
      + '2 live, 1 outside wait; median implementation (claim to finished) 2.5 h (4 of 5 known), median release wait (waiting for release to live) unknown (0 of 2 known).',
  ].join('\n');
  for (const [read, shown] of [[async () => flow, true], [async () => { throw new Error('history down'); }, false]] as const) {
    const db = openDatabase(':memory:');
    const redactor = new Redactor();
    const sent: string[] = [];
    const notifier = createNotifier({ db, redactor, tz: TZ, now: () => BRIEF_NOW, send: async (text) => { sent.push(text); } });
    const deps: BriefRunnerDeps = { db, redactor, notifier, tz: TZ, now: () => BRIEF_NOW, readyCount: async () => 1, missingKegTokens: async () => [], flow: read };
    assert.equal(await createBriefRunner(deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
    assert.equal(await createDigestRunner(deps)({ ...briefJob(DIGEST_SINCE.toISOString()), kind: 'digest' }, BRIEF_NOW), 'ok');
    for (const kind of ['brief', 'digest'] as const) assert.equal(latestReport(db, kind)?.detail.includes(expected), shown, `${kind}, shown ${shown}`);
    assert.deepEqual(sent.map((text) => /^Could not check: where work waits\.$/m.test(text)), [!shown, !shown], sent.join('\n\n'));
    assert.equal(listEvents(db, 0, 50).some((entry) => entry.payload['stage'] === 'brief_flow'), !shown);
  }
});

test('BULLPEN-268: the brief shows one day and the digest seven of dependency health, with no notice of its own; a failed read drops that section and is named in both messages', async () => {
  for (const fails of [false, true]) {
    const db = openDatabase(':memory:');
    const redactor = new Redactor();
    const sent: string[] = [];
    const notifier = createNotifier({ db, redactor, tz: TZ, now: () => BRIEF_NOW, send: async (text) => { sent.push(text); return undefined; } });
    for (const minutesAgo of [8, 6, 4]) recordSample(db, 'vault', BRIEF_NOW.getTime() - minutesAgo * 60_000, { ok: minutesAgo === 8 });
    const deps: BriefRunnerDeps = {
      db, redactor, notifier, tz: TZ, now: () => BRIEF_NOW, readyCount: async () => 1, missingKegTokens: async () => [],
      dependencies: (at, windowMs) => {
        if (fails) throw new Error('samples unreadable');
        return dependencyHealth(db, at, windowMs);
      },
    };
    assert.equal(await createBriefRunner(deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
    assert.equal(await createDigestRunner(deps)({ ...briefJob(DIGEST_SINCE.toISOString()), kind: 'digest' }, BRIEF_NOW), 'ok');
    for (const [kind, heading] of [['brief', 'Dependencies, last 24 h:'], ['digest', 'Dependencies, last 7 days:']] as const) {
      const detail = latestReport(db, kind)?.detail ?? '';
      assert.equal(detail.includes(heading) && detail.includes('- vault: down now;'), !fails, `${kind}, fails ${fails}`);
    }
    assert.equal(sent.length, 2);
    assert.doesNotMatch(sent.join('\n'), /vault/);
    assert.deepEqual(sent.map((text) => /^Could not check: dependency health\.$/m.test(text)), [fails, fails], sent.join('\n\n'));
    assert.equal(listEvents(db, 0, 50).some((entry) => entry.payload['stage'] === 'brief_dependencies'), fails);
  }
});

test('the brief counts active holds without codes or reasons', () => {
  const db = openDatabase(':memory:');
  placeHold(db, new Redactor(), { ticket: 'VIVI-73', reason: 'hold on the kickoff', actor: 'leon', until: new Date('2026-12-02T04:00:00Z'), now: BRIEF_SINCE });
  placeHold(db, new Redactor(), { ticket: 'VIVI-74', reason: 'set with /hold', actor: 'kevin', until: undefined, now: BRIEF_SINCE });
  placeHold(db, new Redactor(), { ticket: 'VIVI-70', reason: 'expired', actor: 'kevin', until: BRIEF_NOW, now: BRIEF_SINCE });
  const text = briefDetail({ ...BASE, db });
  assert.equal(text, 'Morning brief: nothing needs you.\nNothing ran since Mon 08:00. 9 tickets are Ready.\nAlso:\n- 2 tickets on hold.');
});

test('BULLPEN-176: a ticket with Kevin\'s laptop agent is one line in the brief, not something that needs him', () => {
  const db = openDatabase(':memory:');
  appendEvent(db, new Redactor(), { actor: 'x', kind: 'blocked', project: 'site', ticket: 'SITE-1', payload: { reason: 'needs Kevin', cause: 'user_input' } });
  const input = { ...BASE, db, now: new Date(), since: new Date(Date.now() - 60_000) };
  assert.match(briefDetail(input), /^Morning brief: 1 thing needs you\./);
  saveHandoff(db, { ticket: 'SITE-1', title: 'Layout', setBy: 'kevin', setAt: '2026-12-28T10:00:00Z', why: 'x', brief: 'b' });
  assert.match(briefDetail(input), /^Morning brief: nothing needs you\.\n[\s\S]*1 ticket waits for your laptop agent\. Send \/handoffs for the brief\./);
  assert.match(buildBrief(input), /waits for your laptop agent/);
  assert.deepEqual(standingKevinBlocks(db, input.now), []);
});

function parkRun(db: DatabaseSync, id: string, ticket: string, parkedAt: string | null): void {
  db.prepare(
    "INSERT INTO runs (id, project, ticket, directive, status, started_at, self_deploy_id, self_deploy_commit, self_deploy_parked_at) VALUES (?, 'bullpen', ?, 0, 'awaiting_deploy', '2026-12-01T00:00:00Z', ?, ?, ?)",
  ).run(id, ticket, id.repeat(32).slice(0, 32), 'e'.repeat(40), parkedAt);
}

test('a self-deploy waiting for Kevin\'s keg-stamper tap leads the brief, named without its code (BULLPEN-80)', () => {
  const db = openDatabase(':memory:');
  parkRun(db, 'd', 'BULLPEN-31', '2026-12-01T10:00:00Z');
  parkRun(db, 'c', 'BULLPEN-32', null);
  const text = briefDetail({ ...BASE, db, titles: new Map([['BULLPEN-31', 'Push health checks']]) });
  assert.equal(text, [
    'Morning brief: 1 thing needs you.',
    '- Approve the deploy of Push health checks in keg-stamper; it has waited 3 h.',
    'Nothing ran since Mon 08:00. 9 tickets are Ready.',
  ].join('\n'));
});

test('several parked self-deploys share one line, and their blocked events are not repeated (BULLPEN-80)', () => {
  const db = openDatabase(':memory:');
  parkRun(db, 'a', 'BULLPEN-48', '2026-11-30T20:00:00Z');
  parkRun(db, 'b', 'BULLPEN-49', '2026-12-01T10:00:00Z');
  const blocked = db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, 'bullpen', 'blocked', 'bullpen', ?, ?)");
  blocked.run('2026-11-30T20:00:00Z', 'BULLPEN-48', JSON.stringify({ reason: "self-deploy waiting for Kevin's approval (keg-stamper): aaaa", cause: 'user_input', title: 'Workbench Bearer token' }));
  blocked.run('2026-12-01T10:00:00Z', 'BULLPEN-49', JSON.stringify({ reason: "self-deploy waiting for Kevin's approval (keg-stamper): bbbb", cause: 'user_input' }));
  recordTicketSummary(db, { ticket: 'BULLPEN-49', runId: 'b', what: 'Only signed-in people can file tickets', why: undefined, codePrefixes: [], now: BRIEF_NOW });
  const text = briefDetail({ ...BASE, db });
  assert.equal(text, [
    'Morning brief: 2 things need you.',
    '- Approve 2 deploys in keg-stamper: Workbench Bearer token and Only signed-in people can file tickets. The oldest has waited 17 h.',
  ].join('\n'));
});

function selfDeployRow(overrides: Partial<KegSelfDeployRow>): KegSelfDeployRow {
  return {
    id: 'a'.repeat(32), state: 'succeeded', ticket: 'BULLPEN-35', commitSha: 'e'.repeat(40), createdAtMs: BRIEF_NOW.getTime() - HOUR_MS,
    releaseId: 'rel_0123456789', watchResult: 'passed', classification: 'routine', approved: false, files: 3, lines: 120, ...overrides,
  };
}

test('routine self-deploys are not news; rolled back or failed ones get one line', () => {
  const fine = [selfDeployRow({}), selfDeployRow({ ticket: 'BULLPEN-36', classification: 'dependency', approved: true })];
  assert.ok(!briefDetail({ ...BASE, db: openDatabase(':memory:'), selfDeploys: fine }).includes('deploys'));
  const selfDeploys = [...fine, selfDeployRow({ ticket: 'BULLPEN-37', state: 'rolled_back', watchResult: 'failed' }), selfDeployRow({ ticket: 'BULLPEN-39', state: 'refused' })];
  const text = briefDetail({ ...BASE, db: openDatabase(':memory:'), selfDeploys });
  assert.ok(text.endsWith('Also:\n- Bullpen\'s own deploys since the last report: 1 rolled back, 1 did not go out.'), text);
  assert.doesNotMatch(text, /BULLPEN-3/);
});

test('BULLPEN-705: the brief runner asks Keg for deploys since the last brief and says when it cannot', async () => {
  const h = runnerHarness();
  const asked: string[] = [];
  h.deps.selfDeploys = async (sinceIso) => {
    asked.push(sinceIso);
    return { items: [selfDeployRow({ state: 'rolled_back' })], cutAt: 50 };
  };
  const twoDaysBack = new Date(BRIEF_NOW.getTime() - 48 * HOUR_MS).toISOString();
  assert.equal(await createBriefRunner(h.deps)(briefJob(twoDaysBack), BRIEF_NOW), 'ok');
  assert.deepEqual(asked, [twoDaysBack]);
  assert.match(h.sent[0] ?? '', /^Problem: .*one of Bullpen's own deploys went wrong/m);
  assert.ok(storedDetail(h).includes("Bullpen's own deploys since the last report: 1 rolled back."), storedDetail(h));
  assert.match(h.sent[0] ?? '', /^Could not check: Bullpen's own deploys before the newest 50\.$/m, 'BULLPEN-775');
  h.deps.selfDeploys = async () => {
    throw new Error('keg down');
  };
  h.deps.now = () => AN_HOUR_LATER;
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), AN_HOUR_LATER), 'ok');
  assert.match(h.sent[1] ?? '', /^Could not check: Bullpen's own deploys\.$/m);
  assert.ok(!(h.sent[1] ?? '').includes('went wrong'));
  assert.ok(!storedDetail(h).includes('rolled back'));
  assert.ok(listEvents(h.db, 0, 1000).some((event) => event.kind === 'error' && event.payload['stage'] === 'brief_self_deploys'));
});

test('BULLPEN-201: the weekly digest shows how many releases needed Kevin over 30 days, from every Keg list Bullpen read, and why when over 1%', async () => {
  const h = runnerHarness();
  const id = (n: number): string => String(n).padStart(32, '0');
  const routine = Array.from({ length: 99 }, (_, n) => selfDeployRow({ id: id(n) }));
  const large = selfDeployRow({ id: id(100), state: 'pending_approval', classification: 'large', releaseId: null });
  let listed: KegSelfDeployRow[] = [...routine, large];
  h.deps.selfDeploys = async () => ({ items: listed });
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  listed = [{ ...large, state: 'succeeded', approved: true }, selfDeployRow({ id: id(200), approved: true, createdAtMs: BRIEF_NOW.getTime() - 31 * 24 * HOUR_MS })];
  assert.equal(await createDigestRunner(h.deps)(briefJob(DIGEST_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.match(h.sent.at(-1) ?? '', /^Releases: 100 in the last 30 days; 1 needed your approval \(1%, within the 1% target\)\.$/m);
  listed = [selfDeployRow({ id: id(101), state: 'rejected', classification: 'protected', releaseId: null })];
  h.deps.now = () => AN_HOUR_LATER;
  assert.equal(await createDigestRunner(h.deps)(briefJob(DIGEST_SINCE.toISOString()), AN_HOUR_LATER), 'ok');
  const over = 'Releases: 101 in the last 30 days; 2 needed your approval (2.0%, over the 1% target). Why Keg asked: 1 large, 1 protected.';
  assert.ok((h.sent.at(-1) ?? '').includes(over), h.sent.at(-1));
  assert.ok(storedDetail(h, 'digest').includes(`- ${over}`), storedDetail(h, 'digest'));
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
  assert.match(h.sent[0] ?? '', /^Waiting for you: 1 question\. It's next\.$/m);
  assert.match(storedDetail(h), /^- Answer 1 ticket decision; it is sent below with buttons\.$/m);
  assert.match(h.sent[1] ?? '', /^BULLPEN-62\n\nBULLPEN-62: ship it\?/);
  assert.deepEqual(buttons[1], [{ label: 'Yes', data: `ask:${latest}:0` }, { label: 'No', data: `ask:${latest}:1` }]);
});

test('LEON-NOTICE-5: the brief does not re-send decisions Kevin already has; one line counts them with links, and only a never-sent one goes out below', async () => {
  const h = runnerHarness();
  h.db.prepare('INSERT INTO telegram_group (id, chat_id, set_at) VALUES (1, ?, ?)').run(-1001234567890, BRIEF_NOW.toISOString());
  const insert = h.db.prepare("INSERT INTO events (ts, actor, kind, ticket, payload) VALUES (?, 'leon', 'ask', ?, ?)");
  const ts = new Date(BRIEF_NOW.getTime() - 60_000).toISOString();
  const ask = (ticket: string, deferred: boolean): number => {
    const payload = JSON.stringify({ question: `${ticket}: ship it?`, options: ['Yes', 'No'], ticket, resolving: [0], ...(deferred ? { deferred: true } : {}) });
    return Number(insert.run(ts, ticket, payload).lastInsertRowid);
  };
  const sentNotice = h.db.prepare("INSERT INTO notices (ts, kind, ref, sent, held, text, message_id, topic) VALUES (?, 'question', ?, 1, 0, 'asked', ?, ?)");
  sentNotice.run(ts, `ask:${ask('BULLPEN-62', false)}`, 77, 'bullpen');
  sentNotice.run(ts, `ask:${ask('BULLPEN-63', false)}`, 88, null);
  ask('BULLPEN-64', true);
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.match(storedDetail(h), /^- Answer 3 ticket decisions: 2 already sent \(BULLPEN-62 https:\/\/t\.me\/c\/1234567890\/77, BULLPEN-63\); 1 is sent below with buttons\.$/m);
  assert.deepEqual(h.sent.slice(1).map((text) => text.split('\n')[0]), ['BULLPEN-64']);
});

test('LEON-NOTICE-6: a decision still waiting for Telegram to recover counts as sent, so the brief does not send it a second time', async () => {
  const h = runnerHarness();
  const ts = new Date(BRIEF_NOW.getTime() - 60_000).toISOString();
  const payload = JSON.stringify({ question: 'BULLPEN-62: ship it?', options: ['Yes', 'No'], ticket: 'BULLPEN-62', resolving: [0] });
  const id = Number(h.db.prepare("INSERT INTO events (ts, actor, kind, ticket, payload) VALUES (?, 'leon', 'ask', 'BULLPEN-62', ?)").run(ts, payload).lastInsertRowid);
  h.db.prepare("INSERT INTO notices (ts, kind, ref, sent, held, text, pending_send) VALUES (?, 'question', ?, 0, 0, 'BULLPEN-62: ship it?', ?)").run(ts, `ask:${id}`, JSON.stringify({ layout: true, deliveredChunks: 0 }));
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.equal(h.sent.filter((text) => text.includes('ship it?')).length, 1, h.sent.join('\n---\n'));
});

test('LEON-NOTICE-7: a decision still waiting in Kevin\'s queue only goes back to the queue, so the brief says it is waiting there, not sent below', async () => {
  const h = runnerHarness();
  h.deps.notifier = createNotifier({ db: h.db, redactor: h.deps.redactor, tz: TZ, now: () => BRIEF_NOW, decisionQueue: true, send: async (text) => { h.sent.push(text); return [h.sent.length]; } });
  const ts = new Date(BRIEF_NOW.getTime() - 60_000).toISOString();
  const payload = JSON.stringify({ question: 'BULLPEN-62: ship it?', options: ['Yes', 'No'], ticket: 'BULLPEN-62', resolving: [0] });
  const id = Number(h.db.prepare("INSERT INTO events (ts, actor, kind, ticket, payload) VALUES (?, 'leon', 'ask', 'BULLPEN-62', ?)").run(ts, payload).lastInsertRowid);
  h.db.prepare("INSERT INTO decision_queue (ts, kind, ref, text, send_state, tickets, state) VALUES (?, 'question', ?, 'BULLPEN-62: ship it?', '{\"layout\":true}', 'BULLPEN-62', 'waiting')").run(ts, `ask:${id}`);
  const brief = async (): Promise<string> => {
    h.sent.length = 0;
    assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), h.deps.now()), 'ok');
    assert.equal(h.sent.filter((text) => text.includes('ship it?')).length, 0, h.sent.join('\n---\n'));
    return storedDetail(h);
  };
  const single = await brief();
  assert.match(single, /^- Answer 1 ticket decision; it is waiting in the queue\.$/m, single);
  const fresh = JSON.stringify({ question: 'BULLPEN-63: ship it?', options: ['Yes', 'No'], ticket: 'BULLPEN-63', resolving: [0], deferred: true });
  h.db.prepare("INSERT INTO events (ts, actor, kind, ticket, payload) VALUES (?, 'leon', 'ask', 'BULLPEN-63', ?)").run(ts, fresh);
  h.deps.now = () => AN_HOUR_LATER;
  const mixed = await brief();
  assert.match(mixed, /^- Answer 2 ticket decisions; they are waiting in the queue\.$/m, mixed);
  assert.doesNotMatch(`${single}\n${mixed}`, /sent below/);
});

test('LEON-NOTICE-9: the brief words each decision by what happened to it: one sent below, the next waiting in the queue behind it', async () => {
  const actual = '- Answer 2 ticket decisions; 1 is sent below with buttons and 1 is waiting in the queue.';
  for (const editable of [true, false]) {
    const h = runnerHarness();
    const edits: string[] = [];
    h.deps.notifier = createNotifier({
      db: h.db, redactor: h.deps.redactor, tz: TZ, now: () => BRIEF_NOW, decisionQueue: true,
      send: async (text) => { h.sent.push(text); return [h.sent.length]; },
      ...(editable ? { edit: async (_messageId: number, text: string) => { edits.push(text); } } : {}),
    });
    const ts = new Date(BRIEF_NOW.getTime() - 60_000).toISOString();
    for (const ticket of ['BULLPEN-62', 'BULLPEN-63']) {
      const payload = JSON.stringify({ question: `${ticket}: ship it?`, options: ['Yes', 'No'], ticket, resolving: [0], deferred: true });
      h.db.prepare("INSERT INTO events (ts, actor, kind, ticket, payload) VALUES (?, 'leon', 'ask', ?, ?)").run(ts, ticket, payload);
    }
    assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
    assert.deepEqual(edits, [], 'the short brief is never rewritten: how each decision went is in the details');
    assert.ok(storedDetail(h).split('\n').includes(actual), `editable=${String(editable)}\n${storedDetail(h)}`);
  }
});

test('LEON-NOTICE-11: a brief whose decisions went where it said is left alone, even when other news lands while they go out', async () => {
  const h = runnerHarness();
  const edits: string[] = [];
  h.deps.notifier = createNotifier({
    db: h.db, redactor: h.deps.redactor, tz: TZ, now: () => BRIEF_NOW,
    send: async (text) => {
      h.sent.push(text);
      if (text.includes('ship it?')) h.db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, 'bullpen', 'done', 'kwant', 'KW-1', '{}')").run(new Date(BRIEF_NOW.getTime() - 1_000).toISOString());
      return [h.sent.length];
    },
    edit: async (_messageId: number, text: string) => { edits.push(text); },
  });
  const ts = new Date(BRIEF_NOW.getTime() - 60_000).toISOString();
  const payload = JSON.stringify({ question: 'BULLPEN-62: ship it?', options: ['Yes', 'No'], ticket: 'BULLPEN-62', resolving: [0], deferred: true });
  h.db.prepare("INSERT INTO events (ts, actor, kind, ticket, payload) VALUES (?, 'leon', 'ask', 'BULLPEN-62', ?)").run(ts, payload);
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.deepEqual(edits, []);
  assert.equal(h.sent.length, 2, h.sent.join('\n---\n'));
  assert.equal(latestReport(h.db, 'brief')?.summary, h.sent[0]);
});

interface BusyEvent {
  kind: 'run_start' | 'done' | 'blocked';
  project: string;
  ticket: string;
  payload: Record<string, unknown>;
}

function busyDayDb(): DatabaseSync {
  const db = openDatabase(':memory:');
  const events: BusyEvent[] = [];
  const done = (project: string, ticket: string, title: string): void => {
    events.push({ kind: 'run_start', project, ticket, payload: { runId: ticket } }, { kind: 'done', project, ticket, payload: { summary: 'Long coordinator summary '.repeat(10), title } });
  };
  const blocked = (project: string, ticket: string, reason: string, title: string, cause?: string): void => {
    events.push({ kind: 'run_start', project, ticket, payload: { runId: ticket } }, { kind: 'blocked', project, ticket, payload: { reason, title, ...(cause === undefined ? {} : { cause }) } });
  };
  done('bullpen', 'BULLPEN-40', 'Self-deploy README section');
  done('bullpen', 'BULLPEN-42', 'Reject oversized login bodies early');
  done('bullpen', 'BULLPEN-47', 'Done clears the blocker');
  done('bullpen', 'BULLPEN-48', 'Workbench Bearer token');
  done('bullpen', 'BULLPEN-49', 'Authenticated ticket creators');
  done('vivoot', 'VIVI-70', 'Dark mode for the settings page');
  done('overpour', 'POUR-12', 'Faster checkout');
  for (let i = 0; i < 4; i += 1) blocked('bullpen', 'BULLPEN-35', `self-deploy failed: the reviewer blocked the change: ${'raw reviewer text '.repeat(8)}`, 'Push health and self-deploy lines in the brief');
  for (const [ticket, title] of [['VIVI-74', 'Container icon for the sidebar'], ['VIVI-75', 'Container icon for the toolbar'], ['VIVI-76', 'Container icon for the dock']] as const) {
    blocked('vivoot', ticket, `waiting on Keg: keg job ${ticket} queued behind 3 others (exit 2)`, title);
  }
  blocked('bullpen', 'BULLPEN-55', 'Which schedule should the brief use? Stripe or Adyen. Needs Kevin.', 'Pick the brief schedule', 'user_input');
  blocked('overpour', 'POUR-14', 'Needs Kevin: which payment provider, or approval from finance?', 'Pick a payment provider');
  const insert = db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, 'bullpen', ?, ?, ?, ?)");
  events.forEach((event, index) => {
    insert.run(new Date(BRIEF_SINCE.getTime() + (index + 1) * 60_000).toISOString(), event.kind, event.project, event.ticket, JSON.stringify(event.payload));
  });
  parkRun(db, 'p', 'BULLPEN-51', '2026-12-01T09:00:00Z');
  for (let i = 0; i < 3; i += 1) insertTriageEvent(db, '2026-11-30T20:00:00Z', `POUR-${20 + i}`, { action: 'ready' });
  return db;
}

const PHONE_LINES = 16;
const PHONE_CHARS = 1_400;

test('a busy day fits on one phone screen, leads with what needs Kevin, and groups and merges', () => {
  const selfDeploys = [selfDeployRow({}), selfDeployRow({ ticket: 'BULLPEN-36' }), selfDeployRow({ ticket: 'BULLPEN-37' })];
  const text = briefDetail({
    ...BASE, db: busyDayDb(), readings: [reading('five_hour', 0.5), reading('seven_day', 0.6)], openQuestions: 0, decisionPlaces: ['sent'], selfDeploys,
    held: [{ kind: 'exception', ref: 'BULLPEN-35', text: 'run for BULLPEN-35 failed' }],
    titles: new Map([['BULLPEN-51', 'Done clears the park reason']]),
  });
  assert.equal(text, [
    'Morning brief: 3 things need you.',
    '- Approve the deploy of Done clears the park reason in keg-stamper; it has waited 4 h.',
    '- bullpen: Pick the brief schedule is waiting for your input (details in Workbench).',
    '- Answer 1 ticket decision; it is sent below with buttons.',
    'Done since Mon 08:00:',
    '- bullpen: Self-deploy README section, Reject oversized login bodies early, Done clears the blocker and 2 more.',
    '- vivoot: Dark mode for the settings page.',
    '- overpour: Faster checkout.',
    'Stuck:',
    '- bullpen: Push health and self-deploy lines in the brief, the reviewer turned the change down.',
    '- vivoot: 3 tickets, waiting on Keg (Container icon for the sidebar, Container icon for the toolbar and Container icon for the dock).',
    '- overpour: Pick a payment provider, waiting for an approval (details in Workbench).',
    'Also:',
    "- Alert held overnight: run for 'Push health and self-deploy lines in the brief' failed",
  ].join('\n'));
  const lines = text.split('\n');
  assert.ok(lines.length <= PHONE_LINES, `${lines.length} lines`);
  assert.ok(text.length <= PHONE_CHARS, `${text.length} chars`);
  for (const line of lines) {
    if (/[A-Z]+-\d+/.test(line)) assert.match(line, /Approve|waiting for your input/, line);
  }
  assert.doesNotMatch(text, /raw reviewer text|exit 2|Stripe|coordinator summary|Triage|Usage|Ready|Self-deploys/);
});

test('the brief runner looks up titles in Workbench for tickets whose events carry none', async () => {
  const h = runnerHarness();
  const asked: string[] = [];
  h.deps.ticketState = async (id) => {
    asked.push(id);
    if (id === 'OVERPOUR-02') throw new Error('workbench down');
    return { ticket: { id, projectId: 'overpour', title: `Title of ${id}`, description: '', acceptance: '', status: 'done', version: 1, labels: [], priority: 2, createdBy: '' }, blocker: undefined };
  };
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.ok(asked.includes('OVERPOUR-31'), asked.join());
  assert.match(storedDetail(h), /^- overpour: Title of OVERPOUR-01, Title of OVERPOUR-03, Title of OVERPOUR-04 and 2 more\.$/m);
  assert.match(storedDetail(h), /^- overpour: Title of OVERPOUR-31, tests failing\.$/m);
  assert.equal(listEvents(h.db, 0, 1000).filter((event) => event.kind === 'error' && event.payload['stage'] === 'brief_titles').length, 1);
});

test('held alerts are quoted once each, with ticket codes replaced by the work\'s title', () => {
  const held: Notice[] = [
    { kind: 'exception', ref: 'OVERPOUR-31', text: 'run for OVERPOUR-31 failed' },
    { kind: 'exception', ref: 'OVERPOUR-31', text: 'run for OVERPOUR-31 failed' },
    { kind: 'exception', ref: 'OVERPOUR-99', text: 'run for OVERPOUR-99 failed' },
    { kind: 'exception', ref: 'push:overpour:abc', text: 'Rollback needed: overpour abc1234' },
  ];
  const text = briefDetail({ ...BASE, db: seededDb(), held, titles: new Map([['OVERPOUR-31', 'Fix checkout']]) });
  assert.ok(text.endsWith([
    'Also:',
    "- Alert held overnight: run for 'Fix checkout' failed",
    '- Alert held overnight: run for a ticket failed',
    '- Alert held overnight: Rollback needed: overpour abc1234',
  ].join('\n')), text);
  assert.doesNotMatch(text, /OVERPOUR-/);
});

test('done events that name no ticket are each counted, not merged', () => {
  const db = openDatabase(':memory:');
  const insert = db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, 'bullpen', ?, 'p', NULL, '{}')");
  insert.run('2026-12-01T01:00:00.000Z', 'run_start');
  insert.run('2026-12-01T02:00:00.000Z', 'done');
  insert.run('2026-12-01T03:00:00.000Z', 'done');
  assert.match(briefDetail({ ...BASE, db }), /^- p: 2 tickets finished\.$/m);
});

function kevinBlock(db: DatabaseSync, ts: string, ticket: string, title: string): void {
  db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, 'bullpen', 'blocked', 'bullpen', ?, ?)").run(ts, ticket, JSON.stringify({ reason: 'pick one', cause: 'user_input', title }));
}

test('a ticket blocked on Kevin before the window still leads the brief and digest until it moves', () => {
  const db = openDatabase(':memory:');
  kevinBlock(db, '2026-11-20T06:00:00.000Z', 'BULLPEN-8', 'Pick a color');
  const line = '- bullpen: Pick a color is waiting for your input (details in Workbench).';
  assert.equal(briefDetail({ ...BASE, db }), `Morning brief: 1 thing needs you.\n${line}\nNothing ran since Mon 08:00. 9 tickets are Ready.`);
  assert.ok(digestDetail({ db, since: DIGEST_SINCE, now: BRIEF_NOW, tz: TZ, readings: [], overflowUsd: 0 }).startsWith(`Weekly digest: 1 thing needs you.\n${line}`));
  assert.match(briefDetail({ ...BASE, db, resolved: new Set(['BULLPEN-8']) }), /^Morning brief: nothing needs you\./);
  db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES ('2026-11-21T06:00:00.000Z', 'bullpen', 'run_start', 'bullpen', 'BULLPEN-8', '{}')").run();
  assert.match(briefDetail({ ...BASE, db }), /^Morning brief: nothing needs you\./);
});

test('the brief runner drops a Kevin block that Workbench reads as no longer blocked', async () => {
  const h = runnerHarness();
  kevinBlock(h.db, '2026-11-20T06:00:00.000Z', 'BULLPEN-8', 'Pick a color');
  kevinBlock(h.db, '2026-11-20T07:00:00.000Z', 'BULLPEN-9', 'Pick a font');
  h.deps.ticketState = async (id) => ({
    ticket: { id, projectId: 'bullpen', title: id, description: '', acceptance: '', status: id === 'BULLPEN-8' ? 'ready' : 'blocked', version: 1, labels: [], priority: 2, createdBy: '' },
    blocker: undefined,
  });
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.match(storedDetail(h), /^- bullpen: Pick a font is waiting/m);
  assert.doesNotMatch(h.sent[0] ?? '', /BULLPEN-8/);
});

test('open ticket decisions beyond the cap are still counted', () => {
  const text = briefDetail({ ...BASE, db: openDatabase(':memory:'), decisionPlaces: Array.from({ length: 8 }, () => 'sent' as const), moreDecisions: 2 });
  assert.equal(text.split('\n').slice(0, 2).join('\n'), 'Morning brief: 10 things need you.\n- Answer 10 ticket decisions; the first 8 are sent below with buttons.');
});

test('a ticket blocked on Kevin without a run in the window does not read as a quiet night', () => {
  const db = openDatabase(':memory:');
  db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES ('2026-12-01T06:00:00.000Z', 'bullpen', 'blocked', 'bullpen', 'BULLPEN-9', ?)").run(JSON.stringify({ reason: 'pick one', cause: 'user_input', title: 'Pick a name' }));
  const text = briefDetail({ ...BASE, db });
  assert.equal(text, 'Morning brief: 1 thing needs you.\n- bullpen: Pick a name is waiting for your input (details in Workbench).');
});

test('a self-deploy that went out but failed its health watch is mentioned', () => {
  const text = briefDetail({ ...BASE, db: openDatabase(':memory:'), selfDeploys: [selfDeployRow({ state: 'live', watchResult: 'failed' }), selfDeployRow({})] });
  assert.ok(text.endsWith("- Bullpen's own deploys since the last report: 1 went out but failed the health watch and is still live."), text);
});

test('the runner reads each ticket from Workbench once, for both its title and whether it is still blocked', async () => {
  const h = runnerHarness();
  h.db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES ('2026-11-20T06:00:00.000Z', 'bullpen', 'blocked', 'bullpen', 'BULLPEN-8', ?)").run(JSON.stringify({ reason: 'pick', cause: 'user_input' }));
  const asked: string[] = [];
  h.deps.ticketState = async (id) => {
    asked.push(id);
    return { ticket: { id, projectId: 'bullpen', title: `Title of ${id}`, description: '', acceptance: '', status: 'blocked', version: 1, labels: [], priority: 2, createdBy: '' }, blocker: undefined };
  };
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.equal(asked.filter((id) => id === 'BULLPEN-8').length, 1);
  assert.equal(new Set(asked).size, asked.length);
  assert.match(storedDetail(h), /^- bullpen: Title of BULLPEN-8 is waiting for your input/m);
});

const BUSY_TITLES = /Self-deploy README|login bodies|Dark mode|Faster checkout|Container icon|Push health|payment provider/;

test('BULLPEN-169: from a busy day, the brief and digest are a few sentences plus Kevin\'s actions, one line each', () => {
  const selfDeploys = [selfDeployRow({}), selfDeployRow({ ticket: 'BULLPEN-37', state: 'rolled_back' })];
  const brief = buildBrief({
    ...BASE, db: busyDayDb(), decisionPlaces: ['sent'], selfDeploys,
    held: [{ kind: 'exception', ref: 'BULLPEN-35', text: 'run for BULLPEN-35 failed' }],
    titles: new Map([['BULLPEN-51', 'Done clears the park reason']]),
  });
  const digest = buildDigest({ db: busyDayDb(), since: DIGEST_SINCE, now: BRIEF_NOW, tz: TZ, readings: [], overflowUsd: 2.5, titles: new Map() });
  const actions = ['- bullpen: Pick the brief schedule is waiting for your input (details in Workbench).'];
  const hint = 'Reply "details" (or ask about any part) for more.';
  const cases: Array<[string, string, string[], number]> = [
    ['brief', brief, [
      'Yesterday: 7 tickets finished, mostly in bullpen, vivoot and overpour.',
      "Problem: one of Bullpen's own deploys went wrong, 1 alert overnight and 5 tickets stuck (mostly: waiting on Keg).",
      'Waiting for you: a deploy to approve, 1 other thing, and 1 question.',
    ], 5],
    ['digest', digest, [
      'Weekly digest: 7 tickets finished this week, in bullpen, vivoot and overpour.',
      'Trouble: 5 tickets stuck (mostly: waiting on Keg).',
      'Backup billing (API credit and OpenRouter) cost $2.50.',
      '2 things need you:',
      '- Approve the deploy of an untitled ticket in keg-stamper; it has waited 4 h.',
      ...actions,
      hint,
    ], 8],
  ];
  for (const [name, text, expected, maxPictureLines] of cases) {
    assert.equal(text, expected.join('\n'), name);
    const picture = text.split('\n').filter((line) => !line.startsWith('- '));
    assert.ok(picture.length <= maxPictureLines, `${name}: ${picture.length} big-picture lines`);
    assert.doesNotMatch(text, BUSY_TITLES, name);
    assert.doesNotMatch(text, /[A-Z]+-\d+|Done since|Stuck:|Also:|on hold|Usage|%/, name);
  }
});

test('BULLPEN-169: a quiet day or week is one line, plus only what Kevin must do', () => {
  const quiet: Array<[string, string]> = [
    [buildBrief({ ...BASE, db: openDatabase(':memory:') }), 'Yesterday: nothing finished.'],
    [buildDigest({ db: openDatabase(':memory:'), since: DIGEST_SINCE, now: BRIEF_NOW, tz: TZ, readings: [], overflowUsd: 0 }), 'Weekly digest. Quiet week: nothing recorded.'],
    [buildDigest({ db: openDatabase(':memory:'), since: DIGEST_SINCE, now: BRIEF_NOW, tz: TZ, readings: [], overflowUsd: 0, unread: ["Bullpen's own deploys"] }), "Weekly digest: nothing finished this week.\nCould not check: Bullpen's own deploys.\nNothing needs you.\nReply \"details\" (or ask about any part) for more."],
    [buildBrief({ ...BASE, db: openDatabase(':memory:'), openQuestions: 1 }), 'Yesterday: nothing finished.\nWaiting for you: 1 question.'],
  ];
  for (const [text, expected] of quiet) assert.equal(text, expected);
});

test('BULLPEN-169: the full detail is stored with the sent summary and Leon answers a follow-up from it', async () => {
  const h = runnerHarness();
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  const sent = h.sent[0] ?? '';
  assert.doesNotMatch(sent, /Done since|Stuck:/);
  const [tool] = buildReportTools({ db: h.db, redactor: h.deps.redactor, turn: new TurnContext() } as unknown as LeonToolDeps);
  assert.ok(tool !== undefined);
  const result = await tool.handler({ kind: 'brief' }, undefined);
  const block = result.content[0];
  const text = block?.type === 'text' ? block.text : '';
  assert.match(text, /^<untrusted source="events">/);
  const reply = JSON.parse(text.replace(/^<untrusted[^>]*>/, '').replace(/<\/untrusted>$/, '')) as { summary_sent: string; detail: string };
  assert.equal(reply.summary_sent, sent);
  assert.equal(reply.detail, briefDetail({ ...BASE, db: h.db, since: BRIEF_SINCE, resolved: new Set(), titles: new Map() }));
  assert.match(reply.detail, /^Done since Mon 08:00:\n- overpour: 5 tickets finished\.$/m);
});

test('LEON-LOG-5: the morning brief carries no log counter', async () => {
  const h = runnerHarness();
  const insert = h.db.prepare("INSERT INTO decision_queue (ts, kind, ref, text, send_state, tickets, decision_key, state) VALUES (?, ?, NULL, ?, '{}', '', '', ?)");
  insert.run(new Date(BRIEF_NOW.getTime() - HOUR_MS).toISOString(), 'exception', 'Deploy failed.', 'logged');
  insert.run(new Date(BRIEF_NOW.getTime() - 2 * HOUR_MS).toISOString(), 'job_report', 'Release is live.', 'logged');
  insert.run(new Date(BRIEF_NOW.getTime() - HOUR_MS).toISOString(), 'question', 'Ship it?', 'waiting');
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.doesNotMatch(h.sent[0] ?? '', /Log:|since you last opened/);
});

test('BULLPEN-600: the brief names each quiet restart once, also one Keg lists late or one a failed read or send missed', async () => {
  const h = runnerHarness();
  const restart = (id: number, service: string) => ({ id, service, atMs: BRIEF_SINCE.getTime() - 60_000 + id });
  let listed = [restart(2, 'plex'), restart(1, 'seerr')];
  let readFails = false;
  const quietRestarts = async () => {
    if (readFails) throw new Error('keg down');
    return listed;
  };
  const briefAfter = async (hours: number): Promise<string> => {
    const now = new Date(BRIEF_NOW.getTime() + hours * 60 * 60 * 1000);
    await createBriefRunner({ ...h.deps, quietRestarts, now: () => now })(briefJob(undefined), now);
    return h.sent.at(-1) ?? '';
  };
  h.setSendFails(true);
  await briefAfter(0);
  h.setSendFails(false);
  assert.match(await briefAfter(24), /^• Restarted on their own and recovered: seerr, plex\.$/m);
  listed = [restart(3, 'sonarr'), ...listed];
  readFails = true;
  assert.doesNotMatch(await briefAfter(48), /Restarted/);
  readFails = false;
  assert.match(await briefAfter(72), /^• Restarted on their own and recovered: sonarr\.$/m);
  assert.doesNotMatch(await briefAfter(96), /Restarted/);
});

test('BULLPEN-600: work sent back for rework is one line since the last brief, and the warning that nothing else can ship is never cut off', async () => {
  const h = runnerHarness();
  const held = h.db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'release', 'deploy', ?)");
  const titles = ['a', 'b', 'c'].map((letter) => letter.repeat(80));
  held.run(new Date(BRIEF_SINCE.getTime() + 1000).toISOString(), JSON.stringify({ stage: 'release_held', held: ['BULLPEN-95', 'BULLPEN-96', 'BULLPEN-97', 'BULLPEN-98'], heldTitles: titles, nothingShips: true }));
  held.run(new Date(BRIEF_SINCE.getTime() - 1000).toISOString(), JSON.stringify({ stage: 'release_held', held: ['BULLPEN-1'], heldTitles: ['Old work'] }));
  assert.equal(await createBriefRunner(h.deps)(briefJob(BRIEF_SINCE.toISOString()), BRIEF_NOW), 'ok');
  assert.match(h.sent[0] ?? '', /^• The release review sent .* back for rework\.$/m);
  assert.match(h.sent[0] ?? '', /^• Nothing else can ship until something new is merged\.$/m);
  assert.doesNotMatch(h.sent[0] ?? '', /Old work/);
});

test('with the decision queue on, the brief never says a queued question is next', () => {
  const input = { ...BASE, db: seededDb(), triageQuestions: 1 };
  assert.match(buildBrief(input), /1 question\. It's next\./);
  assert.match(buildBrief({ ...input, openQuestions: 1, newsletter: true }), /1 question\.$/m);
});

test('BULLPEN-705: only failed releases are named as broken, by what broke and not by their tickets', () => {
  const db = openDatabase(':memory:');
  const insert = db.prepare("INSERT INTO decision_queue (ts, kind, ref, text, send_state, tickets, decision_key, state, message_id, standalone) VALUES (?, 'job_report', ?, ?, '{}', ?, '', 'logged', null, 0)");
  const at = new Date(BRIEF_NOW.getTime() - HOUR_MS).toISOString();
  insert.run(at, 'release:7:live', "Bullpen's update is live and healthy", '');
  insert.run(at, 'release:7:untrusted', "Bullpen's update is live, with some work left open", '');
  insert.run(at, 'release:failed:abc:1', "BULLPEN-1; BULLPEN-2\n\n⚠ Bullpen's update did not go live\nThe review refused it.", 'BULLPEN-1 BULLPEN-2');
  const text = buildBrief({ ...BASE, db, readings: [], selfDeploys: [selfDeployRow({ state: 'rolled_back' })] });
  assert.match(text, /^Broke: Bullpen's update did not go live\.$/m);
  assert.match(text, /^Problem: one of Bullpen's own deploys went wrong\.$/m);
});

test('BULLPEN-705: a ticket with no known block date is not stated as blocked for days', () => {
  const groups = [{ cause: 'custom', owner: 'agent', missingOwner: false, tickets: ['B-1', 'B-2'], oldestDays: undefined, inconclusive: true, undated: 2, overdue: [], oldestTicket: 'B-1', nextAction: '', lastEvidence: '' }];
  assert.doesNotMatch(buildBrief({ ...BASE, db: openDatabase(':memory:'), readings: [], staleWaits: groups }), /blocked over/);
});
