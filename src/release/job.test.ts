import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';
import type { WorkbenchTicket } from '../clients/workbench.js';
import type { ClaudeAuth } from '../coordinator/env.js';
import type { RunSummary } from '../coordinator/supervisor.js';
import { createNotifier } from '../messaging/notifier.js';
import type { SelfDeployStatus } from '../selfdeploy/submit.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { ReleaseJob } from './job.js';
import type { ReleaseJobDeps } from './job.js';
import { releaseTitle } from './plan.js';
import type { ReleaseRunOutcome } from './workspace.js';

/** BULLPEN-163: the release job ships unreleased merges to main through Keg's gated self-deploy, batched. */

const NOW = new Date('2026-12-12T15:00:00Z');
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const SD_ID = 'c'.repeat(32);
const RELEASE_ID = 'rel-1';
const SUBJECTS = ['BULLPEN-94: setup timing', 'BULLPEN-95: capture', 'chore: deps', 'BULLPEN-95: review fix', 'BULLPEN-127: act then tell'];
const SHIPPED = ['BULLPEN-94', 'BULLPEN-95', 'BULLPEN-127'];
const OK_RUN: ReleaseRunOutcome = { step: 'self-deploy', code: 0, output: '{"state":"succeeded"}' };

interface Setup {
  base?: string | undefined;
  recent?: KegSelfDeployRow[];
  activeRuns?: RunSummary[];
  auth?: ClaudeAuth | undefined;
  /** Workbench status per ticket; created_by `bullpen-triage` marks an untrusted creator. */
  tickets?: Record<string, { status: string; createdBy?: string }>;
  outcome?: ReleaseRunOutcome;
  /** Whether `npm run self-deploy` recorded Keg's 202 for this release. */
  accepted?: boolean;
  status?: Partial<SelfDeployStatus>;
}

function ticket(id: string, status: string, createdBy = 'human'): WorkbenchTicket {
  return { id, projectId: 'bullpen', title: `title of ${id}`, description: '', acceptance: '', status, version: 3, labels: [], priority: 1, createdBy, createdByAuthenticated: true };
}

function row(state: string, createdAtMs: number): KegSelfDeployRow {
  return { id: 'd'.repeat(32), state, ticket: 'BULLPEN-1', commitSha: BASE, createdAtMs, releaseId: null, watchResult: null, classification: null, approved: false, files: null, lines: null };
}

function run(ticketId: string, project: string): RunSummary {
  return { runId: 'r', project, ticket: ticketId, directiveId: 0, status: 'running', startedAt: NOW.toISOString() };
}

function setup(options: Setup = {}) {
  const db = openDatabase(':memory:');
  const sent: string[] = [];
  const notifier = createNotifier({ db, redactor: new Redactor(), tz: 'America/Toronto', now: () => NOW, send: async (text) => { sent.push(text); return [sent.length]; }, edit: async () => undefined });
  const tickets = options.tickets ?? { 'BULLPEN-94': { status: 'blocked' }, 'BULLPEN-95': { status: 'review' }, 'BULLPEN-127': { status: 'in_progress' } };
  const runs: Array<Parameters<ReleaseJobDeps['run']>[0]> = [];
  const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const minted: string[] = [];
  const revoked: string[] = [];
  let accepted = options.accepted ?? true;
  const deps: ReleaseJobDeps = {
    db, redactor: new Redactor(), now: () => NOW, kegUrl: 'https://keg.test', projectName: 'bullpen', dataDir: '/data',
    supervisor: {
      activeRuns: () => options.activeRuns ?? [],
      remoteMain: async () => HEAD,
      mainBundle: async () => ({ dir: '/seed', bundlePath: '/seed/main.bundle', commit: HEAD }),
      autonomousClaudeAuth: async () => ('auth' in options ? options.auth : { kind: 'oauth', token: 'oauth-secret' }),
    },
    keg: {
      liveCommit: async () => ('base' in options ? options.base : BASE),
      recentSelfDeploys: async () => options.recent ?? [],
      selfDeploy: async (id) => ({ id, state: 'succeeded', workbench_task_id: 'BULLPEN-94', commit_sha: HEAD, created_at: NOW.getTime(), release_id: RELEASE_ID, watch_result: 'passed', watch_reason: null, error: null, code: null, ...options.status }),
      mint: async (anchor) => { minted.push(anchor); return { id: 'cred-1', token: 'minted-secret' }; },
      revoke: async (id) => { revoked.push(id); },
    },
    workbench: {
      getTicket: async (id) => ticket(id, tickets[id]?.status ?? 'done', tickets[id]?.createdBy),
      updateTicket: async (id, _version, patch) => { updates.push({ id, patch }); return ticket(id, String(patch['status'])); },
    },
    isTrustedAnchor: async (candidate) => candidate.createdBy === 'human',
    subjectsSince: async () => SUBJECTS,
    run: async (input) => { runs.push(input); return options.outcome ?? OK_RUN; },
    readRecord: () => (accepted ? { selfDeployId: SD_ID, commitSha: HEAD } : undefined),
    removeWorkspace: async () => undefined,
    removeBundle: () => undefined,
    notify: (notice) => notifier.notify(notice),
  };
  const job = new ReleaseJob(deps);
  /** One beat starts the release; the next follows Keg. */
  const tickTwice = async (): Promise<void> => {
    await job.tick();
    await job.whenIdle();
    await job.tick();
  };
  return { db, job, runs, updates, minted, revoked, sent, tickTwice, setAccepted: (value: boolean) => { accepted = value; } };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const FULL_DAY = Array.from({ length: 20 }, (_, index) => row('failed', NOW.getTime() - DAY_MS + 60_000 * (index + 1)));

test('BULLPEN-163: unreleased main starts one batched self-deploy; released main or any brake starts none', async () => {
  const cases: Array<[string, Setup, number]> = [
    ['main differs from the live release', {}, 1],
    ['Keg recorded no release commit', { base: undefined }, 1],
    ['main is the live release', { base: HEAD }, 0],
    ['Keg has a self-deploy in flight', { recent: [row('building', NOW.getTime() - 60_000)] }, 0],
    ['Keg would refuse for its rate limit', { recent: FULL_DAY }, 0],
    ['a bullpen run is active', { activeRuns: [run('BULLPEN-1', 'bullpen')] }, 0],
    ['no Claude credential may start now', { auth: undefined }, 0],
  ];
  for (const [name, options, expected] of cases) {
    const h = setup(options);
    await h.job.tick();
    await h.job.whenIdle();
    assert.equal(h.runs.length, expected, name);
  }
});

test('BULLPEN-163: the self-deploy names the oldest trusted ticket and batches the rest; one release at a time', async () => {
  const h = setup({ tickets: { 'BULLPEN-94': { status: 'blocked', createdBy: 'bullpen-triage' }, 'BULLPEN-95': { status: 'review' }, 'BULLPEN-127': { status: 'blocked' } } });
  await h.job.tick();
  await h.job.tick();
  await h.job.whenIdle();
  assert.equal(h.runs.length, 1);
  const env = h.runs[0]?.selfDeployEnv ?? {};
  assert.equal(env['WORKBENCH_TASK_ID'], 'BULLPEN-95');
  assert.equal(env['BULLPEN_SELF_DEPLOY_ALSO'], 'BULLPEN-94,BULLPEN-127');
  assert.equal(env['BULLPEN_TICKET_TITLE'], 'Ship BULLPEN-94/95/127');
  assert.match(env['BULLPEN_TICKET_ACCEPTANCE'] ?? '', /BULLPEN-127: title of BULLPEN-127/);
  assert.deepEqual(h.minted, ['BULLPEN-95']);
  assert.deepEqual(h.revoked, ['cred-1']);
  assert.equal(h.runs[0]?.reviewerCredential.key, 'CLAUDE_CODE_OAUTH_TOKEN');
  // Submitted and still open: the next beat follows Keg instead of starting another.
  await h.job.tick();
  assert.equal(h.runs.length, 1);
});

test('BULLPEN-163: with no trusted ticket nothing ships and Kevin is told once for that main commit', async () => {
  const untrusted = { status: 'blocked', createdBy: 'bullpen-triage' };
  const h = setup({ tickets: { 'BULLPEN-94': untrusted, 'BULLPEN-95': untrusted, 'BULLPEN-127': untrusted } });
  await h.tickTwice();
  await h.job.whenIdle();
  assert.equal(h.runs.length, 0);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0] ?? '', /none of those tickets was filed by a trusted creator/);
});

test('BULLPEN-163: a live release closes each shipped open ticket with the release id and health; others are left', async () => {
  const cases: Array<[string, Setup]> = [
    ['a ticket in ready', { tickets: { 'BULLPEN-94': { status: 'blocked' }, 'BULLPEN-95': { status: 'review' }, 'BULLPEN-127': { status: 'ready' } } }],
    ['an in-progress ticket a live run holds', { activeRuns: [run('BULLPEN-127', 'other')] }],
  ];
  for (const [name, options] of cases) {
    const h = setup(options);
    await h.tickTwice();
    assert.deepEqual(h.updates.map((update) => update.id), ['BULLPEN-94', 'BULLPEN-95'], name);
    const patch = h.updates[0]?.patch ?? {};
    assert.equal(patch['status'], 'done');
    assert.equal(patch['blocker'], null);
    assert.match(String(patch['result']), /## Proof/);
    assert.match(String(patch['result']), new RegExp(`live: Keg release ${RELEASE_ID}, self-deploy ${SD_ID} succeeded, commit ${HEAD}, health watch passed`));
    assert.match(String(patch['retroactive_reason']), new RegExp(SD_ID));
    // Closed once: the release is ended, so a later beat closes nothing again.
    await h.job.tick();
    assert.equal(h.updates.length, 2, name);
    assert.equal(h.sent.length, 0, name);
  }
});

test('BULLPEN-163: a failed release leaves the tickets and tells Kevin once; a tap wait asks him once, listing them', async () => {
  const cases: Array<[Partial<SelfDeployStatus>, RegExp]> = [
    [{ state: 'rolled_back', release_id: null, watch_result: 'failed', watch_reason: 'readyz failed' }, /did not go live, so those tickets stay open: self-deploy c+ rolled_back: readyz failed/],
    [{ state: 'pending_approval', release_id: null, watch_result: null }, /waits for your tap\. It ships 3 tickets: BULLPEN-94, BULLPEN-95, BULLPEN-127/],
  ];
  for (const [status, said] of cases) {
    const h = setup({ status });
    await h.tickTwice();
    await h.job.tick();
    assert.equal(h.updates.length, 0, status.state);
    assert.equal(h.sent.length, 1, status.state);
    assert.match(h.sent[0] ?? '', said);
  }
});

test('BULLPEN-163: Keg busy (exit 4) defers the next try by an hour; a failure before Keg tells Kevin once', async () => {
  const busy = setup({ accepted: false, outcome: { step: 'self-deploy', code: 4, output: 'self-deploy failed: keg refused: self_deploy_frozen' } });
  await busy.tickTwice();
  await busy.job.whenIdle();
  assert.equal(busy.runs.length, 1, 'deferred: no second run within the hour');
  assert.equal(busy.sent.length, 0);
  const failed = setup({ accepted: false, outcome: { step: 'self-deploy', code: 1, output: 'self-deploy failed: tests failed' } });
  await failed.job.tick();
  await failed.job.whenIdle();
  assert.equal(failed.sent.length, 1);
  assert.match(failed.sent[0] ?? '', /self-deploy failed: self-deploy failed: tests failed/);
});

test('BULLPEN-163: after a restart an accepted release is followed from its record; one Keg never accepted is dropped', async () => {
  const insert = "INSERT INTO self_releases (id, started_at, head, tickets, anchor, state, credential_id) VALUES (?, ?, ?, ?, 'BULLPEN-94', 'preparing', ?)";
  const h = setup();
  h.db.prepare(insert).run('r1', NOW.toISOString(), HEAD, JSON.stringify(SHIPPED), 'cred-0');
  await h.job.tick();
  assert.deepEqual(h.revoked, ['cred-0']);
  assert.equal(h.updates.length, 3, 'followed from the record to Keg: live, so all three closed');
  const dropped = setup({ accepted: false });
  dropped.db.prepare(insert).run('r2', NOW.toISOString(), HEAD, JSON.stringify(SHIPPED), null);
  await dropped.job.tick();
  const ended = listEvents(dropped.db, 0, 50).find((event) => event.payload['stage'] === 'release_abandoned');
  assert.equal(ended?.payload['release'], 'r2');
  assert.equal(dropped.sent.length, 0);
});

test('BULLPEN-163: the release title names every ticket within Keg\'s 120 characters', () => {
  const fourteen = Array.from({ length: 14 }, (_, index) => `BULLPEN-${140 + index}`);
  assert.equal(releaseTitle(fourteen), `Ship BULLPEN-${fourteen.map((id) => id.slice(8)).join('/')}`);
  const many = Array.from({ length: 40 }, (_, index) => `BULLPEN-${1000 + index}`);
  assert.ok(releaseTitle(many).length <= 120);
  assert.match(releaseTitle(many), /\+more$/);
});
