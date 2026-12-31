import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from '../config.js';
import type { RunSummary } from '../coordinator/supervisor.js';
import type { HistoryFeed } from '../history/feed.js';
import { flowOf } from '../history/flow.js';
import { appendEvent } from '../store/events.js';
import { openDatabase } from '../store/db.js';
import { findBuiltinJob, seedBuiltinJobs, setJobActive, TRIAGE_JOB_NAME } from '../store/jobs.js';
import { Redactor } from '../store/redact.js';
import { buildOfficeSnapshot, projectKeyOf, projectLabelOf } from './snapshot-build.js';
import type { SnapshotBuildDeps } from './snapshot-build.js';
import { validateOfficeSnapshot } from './snapshot-schema.js';

const NOW = new Date('2026-12-03T12:00:00.000Z');
const SECRET_TICKET_TEXT = 'ZZ-TOP-SECRET ticket title at 192.0.2.10';

function project(name: string): ProjectConfig {
  return { name, kind: 'code', workbenchProject: name, repo: `https://example.test/${name}.git`, testCommand: ['npm', 'test'], deploy: { kind: 'none' } };
}

function run(runId: string, projectName: string, startedAt: string): RunSummary {
  return { runId, project: projectName, ticket: 'SECRET-1', directiveId: 1, status: 'running', server: 'jonas', startedAt };
}

interface Setup {
  db: DatabaseSync;
  redactor: Redactor;
  deps: SnapshotBuildDeps;
  state: { running: RunSummary[]; leonBusy: boolean; triageBusy: boolean };
}

function setup(publicProjects: string[] = ['overpour', 'kgeng.dev']): Setup {
  const db = openDatabase(':memory:');
  seedBuiltinJobs(db, 30);
  const state = { running: [] as RunSummary[], leonBusy: false, triageBusy: false };
  const deps: SnapshotBuildDeps = {
    db,
    projects: [project('overpour'), project('kgeng.dev'), project('private-thing')],
    publicProjects,
    now: () => NOW,
    activeRuns: () => state.running,
    leonBusy: () => state.leonBusy,
    triageBusy: () => state.triageBusy,
    history: historyOf([]),
  };
  return { db, redactor: new Redactor(), deps, state };
}

function historyOf(changes: [string, string][], generatedAt: string = NOW.toISOString()): HistoryFeed {
  const shipped = changes.map(([projectId, shippedAt]) => ({
    ticket: SECRET_TICKET_TEXT, project: projectId, shipped_at: shippedAt, idea_to_live_hours: 1, waiting_on_kevin_hours: 0, reworked: false, claude_cost_usd: 1,
  }));
  return { generated_at: generatedAt, time_zone: 'UTC', days: [{ day: '2026-12-03', changes: shipped }], weeks: [], flow: flowOf([], new Set(), NOW) };
}

function insertRun(db: DatabaseSync, id: string, projectName: string, startedAt: string, endedAt: string | null, outcome: string | null): void {
  db.prepare('INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome) VALUES (?, ?, ?, 0, ?, ?, ?, ?)')
    .run(id, projectName, SECRET_TICKET_TEXT, endedAt === null ? 'running' : 'ended', startedAt, endedAt, outcome);
}

function storeReady(db: DatabaseSync, projects: string[]): void {
  const ready = projects.map((name, i) => ({ project: name, ticket: `T-${i}`, title: SECRET_TICKET_TEXT, priority: 1, verdict: 'admissible' }));
  const snapshot = { snapshot: { ready, stuck: [], endedBad: [], unhealthy: [], failingChecks: [], secretsDue: [] }, failures: {}, endedBadSince: '' };
  db.prepare('INSERT INTO heartbeat_state (id, snapshot, at) VALUES (1, ?, ?)').run(JSON.stringify(snapshot), NOW.toISOString());
}

test('project key and label derive from the name within the schema charset', () => {
  assert.equal(projectKeyOf('kgeng.dev'), 'kgeng-dev');
  assert.equal(projectKeyOf('Vball_Tracker'), 'vball-tracker');
  assert.equal(projectKeyOf('x'), undefined);
  assert.equal(projectLabelOf('vball-tracker'), 'Vball Tracker');
  assert.equal(projectLabelOf('kgeng.dev'), 'Kgeng.dev');
  assert.equal(projectLabelOf('overpour'), 'Overpour');
  assert.equal(projectLabelOf('---'), undefined);
  assert.ok((projectLabelOf('a'.repeat(80)) ?? '').length <= 40);
});

test('SITE-94: a ticket held from dispatch is not counted as ready', () => {
  const s = setup(['overpour']);
  const ready = [{ project: 'overpour' }, { project: 'overpour', held: true }];
  s.db.prepare('INSERT INTO heartbeat_state (id, snapshot, at) VALUES (1, ?, ?)').run(JSON.stringify({ snapshot: { ready } }), NOW.toISOString());
  assert.equal(buildOfficeSnapshot(s.deps).projects[0]?.ready, 1);
});

test('an empty allowlist lists no projects and every coordinator has project null', () => {
  const s = setup([]);
  s.state.running = [run('r1', 'overpour', '2026-12-03T11:00:00.000Z')];
  const snapshot = buildOfficeSnapshot(s.deps);
  assert.deepEqual(snapshot.projects, []);
  assert.equal(snapshot.agents.find((agent) => agent.id === 'coord-1')?.project, null);
  assert.deepEqual(validateOfficeSnapshot(snapshot), []);
});

test('allowlisted projects are listed; a coordinator on an unlisted project gets null', () => {
  const s = setup(['overpour', 'not-configured']);
  s.state.running = [run('r1', 'overpour', '2026-12-03T10:00:00.000Z'), run('r2', 'private-thing', '2026-12-03T11:00:00.000Z')];
  storeReady(s.db, ['overpour', 'overpour', 'private-thing']);
  s.deps.history = historyOf([['overpour', '2026-12-01T01:00:00.000Z'], ['overpour', '2026-11-30T01:00:00.000Z']]);
  insertRun(s.db, 'later-run', 'overpour', '2026-12-02T00:00:00Z', '2026-12-02T01:00:00.000Z', 'done');
  const snapshot = buildOfficeSnapshot(s.deps);
  assert.deepEqual(snapshot.projects, [{ key: 'overpour', label: 'Overpour', ready: 2, running: true, last_shipped_at: '2026-12-01T01:00:00.000Z' }]);
  assert.deepEqual(snapshot.agents.filter((agent) => agent.role === 'coordinator').map((agent) => [agent.id, agent.project, agent.state, agent.since]), [
    ['coord-1', 'overpour', 'working', '2026-12-03T10:00:00.000Z'],
    ['coord-2', null, 'working', '2026-12-03T11:00:00.000Z'],
  ]);
  assert.deepEqual(validateOfficeSnapshot(snapshot), []);
});

test('coordinators are numbered in start order, whatever order they are listed in', () => {
  const s = setup();
  s.state.running = [run('late', 'overpour', '2026-12-03T11:00:00.000Z'), run('early', 'kgeng.dev', '2026-12-03T09:00:00.000Z')];
  const coordinators = buildOfficeSnapshot(s.deps).agents.filter((agent) => agent.role === 'coordinator');
  assert.deepEqual(coordinators.map((agent) => [agent.id, agent.project]), [['coord-1', 'kgeng-dev'], ['coord-2', 'overpour']]);
});

test('at most ten coordinators fit beside Leon and Tess', () => {
  const s = setup();
  s.state.running = Array.from({ length: 15 }, (_, i) => run(`r${i}`, 'overpour', `2026-12-03T10:${String(i).padStart(2, '0')}:00.000Z`));
  const snapshot = buildOfficeSnapshot(s.deps);
  assert.equal(snapshot.agents.length, 12);
  assert.deepEqual(validateOfficeSnapshot(snapshot), []);
});

test('Leon is working only while a turn is open', () => {
  const s = setup();
  assert.equal(buildOfficeSnapshot(s.deps).agents[0]?.state, 'idle');
  s.state.leonBusy = true;
  assert.equal(buildOfficeSnapshot(s.deps).agents[0]?.state, 'working');
});

test('Tess is paused when the triage job is inactive, working during a pass, else idle', () => {
  const s = setup();
  assert.equal(buildOfficeSnapshot(s.deps).agents[1]?.state, 'idle');
  s.state.triageBusy = true;
  assert.equal(buildOfficeSnapshot(s.deps).agents[1]?.state, 'working');
  const job = findBuiltinJob(s.db, TRIAGE_JOB_NAME, 'triage');
  assert.ok(job !== undefined);
  setJobActive(s.db, job.id, false);
  appendEvent(s.db, s.redactor, { actor: 'leon', kind: 'triage_paused', payload: { job: TRIAGE_JOB_NAME } });
  const paused = buildOfficeSnapshot(s.deps).agents[1];
  assert.equal(paused?.state, 'paused');
  assert.ok(paused !== undefined && paused.since !== NOW.toISOString());
});

test('totals count the last 24 hours only, and never include text', () => {
  const s = setup();
  insertRun(s.db, 'a', 'private-thing', '2026-12-03T01:00:00.000Z', '2026-12-03T02:00:00.000Z', 'done');
  insertRun(s.db, 'b', 'overpour', '2026-12-03T03:00:00.000Z', '2026-12-03T04:00:00.000Z', 'blocked');
  insertRun(s.db, 'c', 'overpour', '2026-11-30T03:00:00.000Z', '2026-11-30T04:00:00.000Z', 'done');
  s.deps.history = historyOf([['private-thing', '2026-12-03T02:00:00.000Z'], ['overpour', '2026-12-02T13:00:00.000Z'], ['overpour', '2026-12-02T11:00:00.000Z']]);
  appendEvent(s.db, s.redactor, { actor: 'triage', kind: 'triage', ticket: 'SECRET-9', payload: { question: SECRET_TICKET_TEXT } });
  const snapshot = buildOfficeSnapshot(s.deps);
  assert.deepEqual(snapshot.totals, { shipped_24h: 2, runs_24h: 2, triaged_24h: 1 });
});

test('BULLPEN-842: a history that has not refreshed keeps its count instead of draining to zero', () => {
  const s = setup();
  s.deps.history = historyOf([['overpour', '2026-12-01T09:00:00.000Z']], '2026-12-01T10:00:00.000Z');
  assert.equal(buildOfficeSnapshot(s.deps).totals.shipped_24h, 1);
});

test('the serialised snapshot carries no ticket text, ids, hosts or private project names', () => {
  const s = setup();
  s.state.running = [run('run-secret-id', 'private-thing', '2026-12-03T11:00:00.000Z')];
  storeReady(s.db, ['overpour', 'private-thing']);
  insertRun(s.db, 'run-secret-id', 'private-thing', '2026-12-03T11:00:00.000Z', null, null);
  insertRun(s.db, 'done-run', 'private-thing', '2026-12-03T01:00:00.000Z', '2026-12-03T02:00:00.000Z', 'done');
  const body = JSON.stringify(buildOfficeSnapshot(s.deps));
  for (const leak of ['ZZ-TOP', '192.168', 'SECRET-1', 'T-0', 'run-secret-id', 'private-thing', 'Private']) {
    assert.ok(!body.includes(leak), leak);
  }
});

test('a corrupt heartbeat state reads as no ready tickets', () => {
  const s = setup();
  s.db.prepare("INSERT INTO heartbeat_state (id, snapshot, at) VALUES (1, 'not json', ?)").run(NOW.toISOString());
  const snapshot = buildOfficeSnapshot(s.deps);
  assert.deepEqual(snapshot.projects.map((entry) => entry.ready), [0, 0]);
});
