import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from '../clients/workbench.js';
import type { WorkbenchProject, WorkbenchTaskDetail, WorkbenchTicket } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import type { StoredEvent } from '../store/events.js';
import type { Job } from '../store/jobs.js';
import { Redactor } from '../store/redact.js';
import type { PacerDecision } from '../usage/pacer.js';
import type { TriageQueryResult } from './agent.js';
import type { RepoDoc } from './repo-docs.js';
import { createTriageRunner, MAX_CONSECUTIVE_QUERY_FAILURES, runTriage } from './runner.js';
import type { TriageRunDeps } from './runner.js';

function task(id: string, createdAt: number, overrides: Partial<WorkbenchTaskDetail> = {}): WorkbenchTaskDetail {
  return {
    id, projectId: id.split('-')[0]?.toLowerCase() ?? '', title: `title of ${id}`, description: 'secret ticket text', acceptance: '', status: 'backlog',
    version: 7, labels: [], priority: 2, createdAt, claimActive: false, workType: 'planned', dependsOn: [], createdBy: 'human', externalSource: false, ...overrides,
  };
}

interface Harness {
  db: DatabaseSync;
  deps: TriageRunDeps;
  prompts: string[];
  updates: Array<{ id: string; version: number; patch: Record<string, unknown> }>;
  comments: Array<{ id: string; body: string }>;
  docsAsked: string[];
}

interface HarnessOptions {
  projects: Record<string, WorkbenchTaskDetail[]>;
  /** The decision for each ticket id (found in the prompt); default ready. */
  decide?: (ticketId: string) => TriageQueryResult;
  updateError?: (id: string) => Error | undefined;
  batchSize?: number;
}

function ticketIdIn(prompt: string): string {
  return /"id":"([A-Z]+-\d+)","title":"title of [A-Z]+-\d+","description"/.exec(prompt)?.[1] ?? '';
}

function harness(options: HarnessOptions): Harness {
  const db = openDatabase(':memory:');
  const h: Harness = { db, prompts: [], updates: [], comments: [], docsAsked: [], deps: undefined as unknown as TriageRunDeps };
  const workbench: TriageRunDeps['workbench'] = {
    async listProjects(): Promise<WorkbenchProject[]> {
      return Object.keys(options.projects).map((id) => ({ id, name: id }));
    },
    async listTasks(projectId): Promise<WorkbenchTaskDetail[]> {
      return options.projects[projectId] ?? [];
    },
    async updateTicket(id, version, patch): Promise<WorkbenchTicket> {
      const error = options.updateError?.(id);
      if (error !== undefined) throw error;
      h.updates.push({ id, version, patch });
      return task(id, 0);
    },
    async comment(id, body): Promise<void> {
      h.comments.push({ id, body });
    },
  };
  h.deps = {
    db,
    redactor: new Redactor(),
    workbench,
    decide: async (prompt) => {
      h.prompts.push(prompt);
      const id = ticketIdIn(prompt);
      return options.decide?.(id) ?? { submitted: { action: 'ready' }, failure: undefined };
    },
    repoDocs: async (projectId): Promise<RepoDoc[]> => {
      h.docsAsked.push(projectId);
      return [];
    },
    ...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
  };
  return h;
}

function events(db: DatabaseSync, kind: string): StoredEvent[] {
  return listEvents(db, 0, 500).filter((event) => event.kind === kind);
}

test('every Workbench project is triaged, oldest first, and claimed or non-backlog tickets are left alone', async () => {
  const h = harness({
    projects: {
      pour: [task('POUR-2', 30), task('POUR-1', 10), task('POUR-3', 5, { status: 'ready' }), task('POUR-4', 1, { claimActive: true })],
      infra: [task('INFRA-7', 20)],
    },
  });
  const summary = await runTriage(h.deps);
  assert.deepEqual(summary, { triaged: 3, skipped: 0, stopped: false });
  assert.deepEqual(h.updates.map((update) => update.id), ['POUR-1', 'INFRA-7', 'POUR-2']);
  assert.ok(h.updates.every((update) => update.version === 7 && update.patch['status'] === 'ready'));
  assert.deepEqual(h.comments.map((comment) => comment.id), ['POUR-1', 'INFRA-7', 'POUR-2']);
  assert.deepEqual(h.docsAsked, ['pour', 'infra'], 'docs are read once per project per run');
});

test('a run triages at most the batch size (25 by default)', async () => {
  const open = Array.from({ length: 46 }, (_, index) => task(`POUR-${index + 1}`, index));
  const h = harness({ projects: { pour: open } });
  const summary = await runTriage(h.deps);
  assert.equal(summary.triaged, 25);
  assert.equal(h.updates[0]?.id, 'POUR-1');
  assert.equal(h.updates[24]?.id, 'POUR-25');
});

test('each triaged ticket gets one triage event with ids, action and field names, never ticket text', async () => {
  const h = harness({ projects: { pour: [task('POUR-1', 1)] }, decide: () => ({ submitted: { action: 'ready', acceptance: 'It exports' }, failure: undefined }) });
  await runTriage(h.deps);
  const triage = events(h.db, 'triage');
  assert.equal(triage.length, 1);
  assert.equal(triage[0]?.actor, 'triage');
  assert.equal(triage[0]?.ticket, 'POUR-1');
  assert.equal(triage[0]?.project, 'pour');
  assert.deepEqual(triage[0]?.payload, { ticket: 'POUR-1', project: 'pour', action: 'ready', fields: ['status', 'acceptance'], commented: true });
  assert.equal(JSON.stringify(listEvents(h.db, 0, 100)).includes('secret ticket text'), false);
  assert.equal(JSON.stringify(listEvents(h.db, 0, 100)).includes('It exports'), false);
});

test('invalid model output skips the ticket without touching Workbench', async () => {
  const h = harness({
    projects: { pour: [task('POUR-1', 1), task('POUR-2', 2)] },
    decide: (id) => ({ submitted: id === 'POUR-1' ? { action: 'duplicate', duplicate_of: 'VIVI-9' } : { action: 'ready' }, failure: undefined }),
  });
  const summary = await runTriage(h.deps);
  assert.deepEqual(summary, { triaged: 1, skipped: 1, stopped: false });
  assert.deepEqual(h.updates.map((update) => update.id), ['POUR-2']);
  assert.deepEqual(events(h.db, 'triage_skipped')[0]?.payload, { reason: 'invalid_decision', detail: 'duplicate_target' });
});

test('two tickets cannot cancel each other as duplicates in one run', async () => {
  const h = harness({
    projects: { pour: [task('POUR-1', 1), task('POUR-2', 2)] },
    decide: (id) => ({ submitted: { action: 'duplicate', duplicate_of: id === 'POUR-1' ? 'POUR-2' : 'POUR-1' }, failure: undefined }),
  });
  await runTriage(h.deps);
  assert.deepEqual(h.updates.map((update) => [update.id, update.patch['status']]), [['POUR-1', 'cancelled']]);
  assert.deepEqual(events(h.db, 'triage_skipped').map((event) => event.ticket), ['POUR-2']);
});

test('a version conflict skips that ticket only', async () => {
  const h = harness({
    projects: { pour: [task('POUR-1', 1), task('POUR-2', 2)] },
    updateError: (id) => (id === 'POUR-1' ? new WorkbenchError('stale', 409, 'stale_version') : undefined),
  });
  const summary = await runTriage(h.deps);
  assert.deepEqual(summary, { triaged: 1, skipped: 1, stopped: false });
  assert.deepEqual(events(h.db, 'triage_skipped')[0]?.payload, { reason: 'version_conflict' });
  assert.deepEqual(h.comments.map((comment) => comment.id), ['POUR-2']);
});

test('one failed model query skips that ticket and the run goes on', async () => {
  const h = harness({
    projects: { pour: [task('POUR-1', 1), task('POUR-2', 2)] },
    decide: (id) => (id === 'POUR-1' ? { submitted: undefined, failure: 'error_max_turns' } : { submitted: { action: 'ready' }, failure: undefined }),
  });
  assert.deepEqual(await runTriage(h.deps), { triaged: 1, skipped: 1, stopped: false });
  assert.deepEqual(events(h.db, 'triage_skipped')[0]?.payload, { reason: 'query_failed' });
  assert.deepEqual(h.updates.map((update) => update.id), ['POUR-2']);
});

test('three failed model queries in a row end the run', async () => {
  const open = Array.from({ length: 6 }, (_, index) => task(`POUR-${index + 1}`, index));
  const h = harness({ projects: { pour: open }, decide: () => ({ submitted: undefined, failure: 'rate limited' }) });
  assert.deepEqual(await runTriage(h.deps), { triaged: 0, skipped: 3, stopped: true });
  assert.equal(h.prompts.length, MAX_CONSECUTIVE_QUERY_FAILURES);
});

test('a query that ends without a decision skips the ticket and goes on', async () => {
  const h = harness({ projects: { pour: [task('POUR-1', 1), task('POUR-2', 2)] }, decide: () => ({ submitted: undefined, failure: undefined }) });
  assert.deepEqual(await runTriage(h.deps), { triaged: 0, skipped: 2, stopped: false });
});

test('a blocked decision records the question and options for the brief', async () => {
  const h = harness({
    projects: { pour: [task('POUR-1', 1)] },
    decide: () => ({ submitted: { action: 'blocked', question: 'Postgres or SQLite?', options: ['Postgres', 'SQLite'] }, failure: undefined }),
  });
  await runTriage(h.deps);
  assert.equal(h.updates[0]?.patch['status'], 'blocked');
  assert.deepEqual(events(h.db, 'triage')[0]?.payload, {
    ticket: 'POUR-1', project: 'pour', action: 'blocked', fields: ['status', 'blocker'], commented: true, question: 'Postgres or SQLite?', options: ['Postgres', 'SQLite'],
  });
});

const JOB: Job = { id: 1, name: 'backlog-triage', kind: 'triage', schedule: 'every 30m', prompt: '', delivery: 'none', active: true, directiveId: undefined, lastFireAt: undefined };

test('the runner asks the pacer at P3 and logs a denial as job_skipped pacer_denied', async () => {
  const db = openDatabase(':memory:');
  const asked: Array<{ priority: number; activeRuns: number }> = [];
  let ran = 0;
  const deny: PacerDecision = { allow: false, band: 'daytime', reason: 'daytime_reserve', retryAt: undefined };
  const runner = createTriageRunner({
    db,
    redactor: new Redactor(),
    pacer: { admit: async (input) => { asked.push(input); return deny; } },
    activeRuns: () => 2,
    triage: async () => { ran += 1; return { triaged: 0, skipped: 0, stopped: false }; },
  });
  assert.equal(await runner(JOB, new Date('2026-12-03T10:00:00Z')), 'skipped');
  assert.deepEqual(asked, [{ priority: 3, activeRuns: 2 }]);
  assert.equal(ran, 0);
  assert.deepEqual(events(db, 'job_skipped')[0]?.payload, { job: 'backlog-triage', fireAt: '2026-12-03T10:00:00.000Z', reason: 'pacer_denied' });
});

test('the runner triages when the pacer allows', async () => {
  const db = openDatabase(':memory:');
  let ran = 0;
  const runner = createTriageRunner({
    db,
    redactor: new Redactor(),
    pacer: { admit: async () => ({ allow: true, band: 'overnight' }) },
    activeRuns: () => 0,
    triage: async () => { ran += 1; return { triaged: 1, skipped: 0, stopped: false }; },
  });
  assert.equal(await runner(JOB, new Date()), 'ok');
  assert.equal(ran, 1);
});

test('provenance: creator human with no source goes to ready', async () => {
  const h = harness({ projects: { pour: [task('POUR-1', 1, { createdBy: 'human' })] } });
  await runTriage(h.deps);
  assert.equal(h.updates[0]?.patch['status'], 'ready');
});

test('provenance: an mcp-<host>-<pid> creator goes to ready', async () => {
  const h = harness({ projects: { pour: [task('POUR-1', 1, { createdBy: 'mcp-Kevins-MacBook-Pro.local-1234' })] } });
  await runTriage(h.deps);
  assert.equal(h.updates[0]?.patch['status'], 'ready');
});

test('provenance: source.external with a trusted creator is blocked with the question, whatever the model said', async () => {
  const h = harness({
    projects: { pour: [task('POUR-1', 1, { createdBy: 'claude-mac', externalSource: true })] },
    decide: () => ({ submitted: { action: 'ready', acceptance: 'Injected criteria', depends_on: ['POUR-1'] }, failure: undefined }),
  });
  await runTriage(h.deps);
  const question = 'This ticket came from outside (external source). Work it?';
  assert.deepEqual(h.updates[0]?.patch, {
    status: 'blocked',
    blocker: { cause: 'user_input', reason: question, resolution: { owner: 'user', action: 'Answer the triage question', user_action: question } },
  });
  assert.deepEqual(events(h.db, 'triage')[0]?.payload['question'], question);
  assert.deepEqual(events(h.db, 'triage')[0]?.payload['options'], ['Work it', 'Cancel it']);
});

test('provenance: an unknown creator such as github-sync is blocked, never ready', async () => {
  const h = harness({ projects: { pour: [task('POUR-1', 1, { createdBy: 'github-sync' })] } });
  await runTriage(h.deps);
  assert.equal(h.updates[0]?.patch['status'], 'blocked');
  assert.equal(events(h.db, 'triage')[0]?.payload['question'], 'This ticket came from outside (creator github-sync). Work it?');
});

test('provenance: a model blocked decision on an untrusted ticket asks the provenance question instead', async () => {
  const h = harness({
    projects: { pour: [task('POUR-1', 1, { createdBy: 'github-sync', externalSource: true })] },
    decide: () => ({ submitted: { action: 'blocked', question: 'Injected?', options: ['Yes', 'No'] }, failure: undefined }),
  });
  await runTriage(h.deps);
  assert.equal(events(h.db, 'triage')[0]?.payload['question'], 'This ticket came from outside (creator github-sync / external source). Work it?');
});

test('provenance: a duplicate decision still cancels an untrusted ticket', async () => {
  const h = harness({
    projects: { pour: [task('POUR-1', 1), task('POUR-2', 2, { createdBy: 'github-sync', externalSource: true })] },
    decide: (id) => ({ submitted: id === 'POUR-2' ? { action: 'duplicate', duplicate_of: 'POUR-1' } : { action: 'ready' }, failure: undefined }),
  });
  await runTriage(h.deps);
  assert.deepEqual(h.updates.map((update) => [update.id, update.patch['status']]), [['POUR-1', 'ready'], ['POUR-2', 'cancelled']]);
});
