import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WorkbenchError } from '../clients/workbench.js';
import type { TicketBlocker, WorkbenchTaskDetail, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { createDependencySweeper, FULL_SWEEP_INTERVAL_MS, unblockDoneDependencies } from './dependency-unblock.js';
import { protectedUnblockRefusal } from '../dispatch-authority.js';
import { AWAITING_RELEASE_ACTION } from '../coordinator/finalize.js';
import type { DependencyWorkbench } from './dependency-unblock.js';

const BULLPEN_PROJECT: ProjectConfig = {
  name: 'bullpen', kind: 'code', workbenchProject: 'bullpen', repo: 'https://example.invalid/bullpen.git', testCommand: ['npm', 'test'], deploy: { kind: 'keg', kegService: 'bullpen', deployCommand: ['npm', 'run', 'deploy'] }, healthUrl: 'https://example.invalid/',
};
const PROJECTS: ProjectConfig[] = [BULLPEN_PROJECT];

interface Spec {
  status: string;
  projectId?: string;
  labels?: string[];
  blocker?: TicketBlocker;
  kevinStep?: Record<string, unknown>;
  blockedBy?: string[];
  dependsOn?: string[];
  version?: number;
}

function specOf(tickets: Record<string, Spec>, id: string): Spec {
  const spec = tickets[id];
  if (spec === undefined) throw new Error(`no fixture ticket ${id}`);
  return spec;
}

function detail(id: string, spec: Spec): WorkbenchTaskDetail {
  return {
    id, projectId: spec.projectId ?? 'bullpen', title: id, description: '', acceptance: '', status: spec.status, version: spec.version ?? 3, labels: spec.labels ?? [],
    priority: 2, createdBy: 'human', createdAt: 1, claimActive: false, workType: '', dependsOn: spec.dependsOn ?? (spec.blocker?.resolutionTaskId === undefined ? [] : [spec.blocker.resolutionTaskId]), externalSource: false, blockedBy: spec.blockedBy ?? [],
  };
}

function harness(tickets: Record<string, Spec>, failComment = false, projects: ProjectConfig[] = PROJECTS, listFails: readonly string[] = []) {
  const updates: Array<[string, Record<string, unknown>]> = [];
  const comments: string[] = [];
  const shapes: unknown[] = [];
  const workbench: DependencyWorkbench = {
    async listTasks(projectId) {
      if (listFails.includes(projectId)) throw new WorkbenchError(`workbench unreachable: GET /api/tasks?project_id=${projectId}&status=active: The operation was aborted due to timeout`, 0, 'unavailable');
      return Object.entries(tickets).filter(([, spec]) => (spec.projectId ?? 'bullpen') === projectId && spec.status !== 'done').map(([id, spec]) => detail(id, spec));
    },
    async getTicketState(id) {
      const spec = tickets[id];
      if (spec === undefined) throw new Error('missing');
      return { ticket: detail(id, spec), blocker: spec.blocker, rawBlocker: { resolution: { user_action: '', ...spec.kevinStep } } };
    },
    async getTicket(id): Promise<WorkbenchTicket> {
      const spec = tickets[id];
      if (spec === undefined) throw new Error('missing');
      return detail(id, spec);
    },
    async updateTicket(id, version, patch) {
      updates.push([id, patch]);
      const spec = specOf(tickets, id);
      if (version !== (spec.version ?? 3)) throw new WorkbenchError('version conflict', 409);
      tickets[id] = { ...spec, status: String(patch['status']), version: version + 1, ...(patch['blocker'] === null ? { blocker: undefined } : {}) };
      return detail(id, specOf(tickets, id));
    },
    async comment(id, body, shape) {
      if (failComment) throw new Error('comment failed');
      comments.push(`${id}: ${body}`);
      if (shape !== undefined) shapes.push(shape);
    },
  };
  const db = openDatabase(':memory:');
  const deps = { db, redactor: new Redactor(), projects, workbench };
  const poll = createDependencySweeper(deps, () => new Date(0));
  return { db, updates, comments, shapes, poll, run: () => unblockDoneDependencies(deps) };
}

const waitsOn = (task: string, owner = 'agent'): TicketBlocker => ({ cause: 'dependency', reason: `waits on ${task}`, resolutionOwner: owner, resolutionTaskId: task });

test('a dependency-blocked ticket goes Ready once its dependency is done (BULLPEN-39)', async () => {
  const h = harness({
    'BULLPEN-62': { status: 'done' },
    'BULLPEN-63': { status: 'blocked', blocker: waitsOn('BULLPEN-62') },
    'BULLPEN-39': { status: 'blocked', blocker: waitsOn('BULLPEN-62', 'user') },
  });
  assert.deepEqual(await h.run(), ['BULLPEN-63 (BULLPEN-62 done)', 'BULLPEN-39 (BULLPEN-62 done)']);
  assert.deepEqual(h.updates.map(([id, patch]) => [id, patch]), [
    ['BULLPEN-63', { status: 'ready', blocker: null }],
    ['BULLPEN-39', { status: 'ready', blocker: null, off_kevin_list: { withdrawn: 'The ticket it waited on, BULLPEN-62, finished.' } }],
  ]);
  assert.match(h.comments[0] ?? '', /dependency BULLPEN-62 is done/);
  assert.equal(listEvents(h.db, 0, 1000).filter((event) => event.kind === 'ticket_decision').length, 2);
});

test('a run Kevin stopped stays stopped: its user_input blocker is never swept, even when a task it names is done', async () => {
  const stopped: TicketBlocker = { cause: 'user_input', reason: 'Run stopped: Kevin asked to stop', resolutionOwner: 'user', resolutionTaskId: 'BULLPEN-62' };
  const h = harness({
    'BULLPEN-62': { status: 'done' },
    'BULLPEN-70': { status: 'blocked', blocker: stopped },
  });
  assert.deepEqual(await h.run(), []);
  assert.deepEqual(h.updates, []);
});

test('nothing moves while the dependency is open, another dependency is open, or a guard refuses; BULLPEN-258: nor while merged work waits for its release', async () => {
  const h = harness({
    'BULLPEN-62': { status: 'in_progress' },
    'BULLPEN-61': { status: 'done' },
    'BULLPEN-63': { status: 'blocked', blocker: waitsOn('BULLPEN-62') },
    'BULLPEN-64': { status: 'blocked', blocker: waitsOn('BULLPEN-61'), blockedBy: ['BULLPEN-62', 'BULLPEN-61'] },
    'BULLPEN-65': { status: 'blocked', blocker: waitsOn('BULLPEN-61'), labels: ['human-only'] },
    'BULLPEN-66': { status: 'blocked', blocker: waitsOn('BULLPEN-61', 'human') },
    'BULLPEN-67': { status: 'blocked', blocker: { cause: 'user_input', reason: 'q', resolutionOwner: 'user' } },
    'BULLPEN-68': { status: 'blocked', blocker: { cause: 'user_input', reason: 'decide', resolutionOwner: 'user', resolutionTaskId: 'BULLPEN-61' } },
    'BULLPEN-69': { status: 'blocked', blocker: { cause: 'dependency', reason: 'merged', resolutionOwner: 'agent', resolutionAction: AWAITING_RELEASE_ACTION }, dependsOn: ['BULLPEN-61'] },
    'BULLPEN-75': { status: 'blocked', blocker: { cause: 'dependency', reason: 'merged', resolutionOwner: 'agent', resolutionAction: AWAITING_RELEASE_ACTION, resolutionTaskId: 'BULLPEN-61' }, dependsOn: ['BULLPEN-61'] },
  });
  assert.deepEqual(await h.run(), []);
  assert.deepEqual(h.updates, []);
});

test('BULLPEN-258: a ticket blocked on a release under the legacy awaiting text is not woken by a finished dependency', async () => {
  const legacy = 'ships with next self-deploy';
  const h = harness({
    'BULLPEN-61': { status: 'done' },
    'BULLPEN-70': { status: 'blocked', blocker: { cause: 'dependency', reason: 'merged', resolutionOwner: 'agent', resolutionAction: legacy, resolutionTaskId: 'BULLPEN-61' }, dependsOn: ['BULLPEN-61'] },
  });
  assert.deepEqual(await h.run(), []);
  assert.deepEqual(h.updates, []);
});

test('BULLPEN-258: a finished dependency wakes its ticket once; a duplicate sweep at the same moment or a later poll does not wake it again', async () => {
  const tickets: Record<string, Spec> = { 'BULLPEN-62': { status: 'done' }, 'BULLPEN-63': { status: 'blocked', blocker: waitsOn('BULLPEN-62') } };
  const h = harness(tickets);
  const woken = [...(await Promise.all([h.run(), h.run()])).flat(), ...(await h.run())];
  assert.deepEqual(woken, ['BULLPEN-63 (BULLPEN-62 done)']);
  assert.equal(h.comments.length, 1);
  assert.equal(listEvents(h.db, 0, 1000).filter((event) => event.kind === 'ticket_decision').length, 1);
  assert.equal(tickets['BULLPEN-63']?.status, 'ready');
});

test('BULLPEN-214: a project whose listing times out is logged and skipped; the other projects are still swept', async () => {
  const pour: ProjectConfig = { ...BULLPEN_PROJECT, name: 'overpour', workbenchProject: 'pour' };
  const h = harness({
    'POUR-1': { status: 'done', projectId: 'pour' }, 'POUR-2': { status: 'blocked', projectId: 'pour', blocker: waitsOn('POUR-1') },
    'BULLPEN-62': { status: 'done' }, 'BULLPEN-63': { status: 'blocked', blocker: waitsOn('BULLPEN-62') },
  }, false, [pour, BULLPEN_PROJECT], ['pour']);
  assert.deepEqual(await h.run(), ['BULLPEN-63 (BULLPEN-62 done)']);
  assert.deepEqual(listEvents(h.db, 0, 1000).filter((event) => event.kind === 'error').map((event) => [event.ticket, /timeout/.test(JSON.stringify(event.payload))]), [['pour', true]]);
});

test('tickets of unmanaged projects are never swept', async () => {
  const h = harness({
    'X-1': { status: 'done', projectId: 'elsewhere' },
    'X-2': { status: 'blocked', projectId: 'elsewhere', blocker: waitsOn('X-1') },
  });
  assert.deepEqual(await h.run(), []);
  assert.deepEqual(h.updates, []);
});

test('done dependencies still listed in blocked_by do not hold a ticket back; a failed comment still records the move', async () => {
  const h = harness({
    'BULLPEN-62': { status: 'done' },
    'BULLPEN-61': { status: 'done' },
    'BULLPEN-63': { status: 'blocked', blocker: waitsOn('BULLPEN-62'), blockedBy: ['BULLPEN-62', 'BULLPEN-61'] },
  }, true);
  assert.deepEqual(await h.run(), ['BULLPEN-63 (BULLPEN-62 done)']);
  assert.equal(listEvents(h.db, 0, 1000).filter((event) => event.kind === 'ticket_decision').length, 1);
});

test('a listed blocker that is not a dependency needs no per-ticket read', async () => {
  const h = harness({ 'BULLPEN-62': { status: 'done' } });
  let reads = 0;
  const workbench: DependencyWorkbench = {
    listTasks: async () => [
      { ...detail('BULLPEN-70', { status: 'blocked' }), listedBlocker: { cause: 'user_input', reason: 'q', resolutionOwner: 'user' } },
      { ...detail('BULLPEN-71', { status: 'blocked' }), listedBlocker: null },
    ],
    getTicketState: async () => { reads += 1; throw new Error('not expected'); },
    getTicket: async () => detail('BULLPEN-62', { status: 'done' }),
    updateTicket: async () => detail('x', { status: 'ready' }),
    comment: async () => undefined,
  };
  assert.deepEqual(await unblockDoneDependencies({ db: h.db, redactor: new Redactor(), projects: PROJECTS, workbench }), []);
  assert.equal(reads, 0);
});

test('a blocker task that is not a declared dependency (depends_on) is not trusted', async () => {
  const h = harness({
    'BULLPEN-62': { status: 'done' },
    'BULLPEN-63': { status: 'blocked', blocker: waitsOn('BULLPEN-62'), dependsOn: [] },
  });
  assert.deepEqual(await h.run(), []);
  assert.deepEqual(h.updates, []);
});

test('an open declared dependency holds the ticket even when the blocker task is done', async () => {
  const h = harness({
    'BULLPEN-62': { status: 'done' },
    'BULLPEN-61': { status: 'in_progress' },
    'BULLPEN-63': { status: 'blocked', blocker: waitsOn('BULLPEN-62'), dependsOn: ['BULLPEN-62', 'BULLPEN-61'] },
  });
  assert.deepEqual(await h.run(), []);
});

test('BULLPEN-PICK-2: a cancelled declared dependency does not hold the ticket once the blocker task is done, as in Workbench', async () => {
  const h = harness({
    'BULLPEN-62': { status: 'done' },
    'BULLPEN-61': { status: 'cancelled' },
    'BULLPEN-63': { status: 'blocked', blocker: waitsOn('BULLPEN-62'), dependsOn: ['BULLPEN-62', 'BULLPEN-61'] },
  });
  assert.deepEqual(await h.run(), ['BULLPEN-63 (BULLPEN-62 done)']);
  assert.deepEqual(h.updates, [['BULLPEN-63', { status: 'ready', blocker: null }]]);
});

test('BULLPEN-PICK-2b: a ticket whose own blocker task was cancelled goes back to triage once, naming it, and never to Ready', async () => {
  const h = harness({
    'BULLPEN-61': { status: 'cancelled' },
    'BULLPEN-63': { status: 'blocked', blocker: waitsOn('BULLPEN-61') },
  });
  assert.deepEqual(await h.run(), []);
  assert.deepEqual(h.updates, [['BULLPEN-63', { status: 'needs_spec', blocker: null }]]);
  assert.equal(h.comments.length, 1);
  assert.match(h.comments[0] ?? '', /^BULLPEN-63: .*BULLPEN-61 was cancelled/);
  assert.deepEqual(h.shapes, [{ type: 'note', to: 'Triage' }], 'BULLPEN-621');
  assert.deepEqual(await h.run(), []);
  assert.deepEqual(await h.poll(['bullpen']), []);
  assert.equal(h.updates.length, 1);
  assert.equal(h.comments.length, 1);
  assert.equal(listEvents(h.db, 0, 1000).filter((event) => event.kind === 'ticket_decision' && event.payload['result'] === 'triage').length, 1);
});

test('a user-owned dependency blocker clears when its dependency is done', async () => {
  const h = harness({
    'BULLPEN-62': { status: 'done' },
    'BULLPEN-39': { status: 'blocked', blocker: waitsOn('BULLPEN-62', 'user') },
  });
  assert.deepEqual(await h.run(), ['BULLPEN-39 (BULLPEN-62 done)']);
  assert.deepEqual(h.updates, [['BULLPEN-39', { status: 'ready', blocker: null, off_kevin_list: { withdrawn: 'The ticket it waited on, BULLPEN-62, finished.' } }]]);
});

test('each auto-clear guard refuses: cause, managed project, human-step/human-only, owner, protected project', async () => {
  const projects: ProjectConfig[] = [
    ...PROJECTS,
    { ...BULLPEN_PROJECT, name: 'workbench', workbenchProject: 'bench' },
    { ...BULLPEN_PROJECT, name: 'kegclaude', workbenchProject: 'agentconfig' },
  ];
  const tickets: Record<string, Spec> = {
    'BULLPEN-62': { status: 'done' },
    'BULLPEN-80': { status: 'blocked', blocker: { cause: 'user_input', reason: 'decide', resolutionOwner: 'user', resolutionTaskId: 'BULLPEN-62' }, dependsOn: ['BULLPEN-62'] },
    'BULLPEN-81': { status: 'blocked', blocker: waitsOn('BULLPEN-62', 'user'), labels: ['human-step'] },
    'BULLPEN-82': { status: 'blocked', blocker: waitsOn('BULLPEN-62', 'user'), labels: ['human-only'] },
    'BULLPEN-83': { status: 'blocked', blocker: waitsOn('BULLPEN-62', 'human') },
    'BENCH-1': { status: 'blocked', projectId: 'bench', blocker: waitsOn('BULLPEN-62', 'user') },
    'AGENTCONFIG-1': { status: 'blocked', projectId: 'agentconfig', blocker: waitsOn('BULLPEN-62') },
    'X-2': { status: 'blocked', projectId: 'elsewhere', blocker: waitsOn('BULLPEN-62', 'user') },
  };
  const h = harness(tickets);
  const workbench: DependencyWorkbench = {
    listTasks: async (projectId) => Object.entries(tickets).filter(([, spec]) => (spec.projectId ?? 'bullpen') === projectId && spec.status !== 'done').map(([id, spec]) => detail(id, spec)),
    getTicketState: async (id) => ({ ticket: detail(id, specOf(tickets, id)), blocker: specOf(tickets, id).blocker }),
    getTicket: async (id) => detail(id, specOf(tickets, id)),
    updateTicket: async (id) => { h.updates.push([id, {}]); return detail(id, { status: 'ready' }); },
    comment: async () => undefined,
  };
  const unblocked = await unblockDoneDependencies({ db: h.db, redactor: new Redactor(), projects, workbench });
  assert.deepEqual(unblocked, []);
  assert.deepEqual(h.updates, []);
  assert.equal(protectedUnblockRefusal(detail('BENCH-1', specOf(tickets, 'BENCH-1')), projects), 'tickets in protected project workbench can only be edited by Kevin or the self-audit');
  assert.equal(protectedUnblockRefusal(detail('BULLPEN-39', { status: 'blocked' }), projects), undefined, "Bullpen's own tickets are the ticket's example");
});

test('full sweeps are rate-bounded; project-scoped sweeps after a run end always run', async () => {
  let lists = 0;
  const workbench: DependencyWorkbench = {
    listTasks: async () => { lists += 1; return []; },
    getTicketState: async () => { throw new Error('not expected'); },
    getTicket: async () => { throw new Error('not expected'); },
    updateTicket: async () => { throw new Error('not expected'); },
    comment: async () => undefined,
  };
  let clock = 0;
  const sweep = createDependencySweeper({ db: openDatabase(':memory:'), redactor: new Redactor(), projects: PROJECTS, workbench }, () => new Date(clock));
  await sweep();
  await sweep();
  assert.equal(lists, 1, 'a second full sweep inside the interval is skipped');
  await sweep(['bullpen']);
  assert.equal(lists, 2, 'a scoped sweep always runs');
  clock += FULL_SWEEP_INTERVAL_MS;
  await sweep();
  assert.equal(lists, 3);
});

test('BULLPEN-711: a wait on Kevin handed back to triage because its task was cancelled says so', async () => {
  const h = harness({
    'BULLPEN-62': { status: 'cancelled' },
    'BULLPEN-39': { status: 'blocked', blocker: waitsOn('BULLPEN-62', 'user') },
  });
  await h.run();
  assert.deepEqual(h.updates, [['BULLPEN-39', { status: 'needs_spec', blocker: null, off_kevin_list: { withdrawn: 'The ticket it waited on, BULLPEN-62, was cancelled.' } }]]);
});

test('BULLPEN-711: a finished dependency gives no reason when the wait also names a step for Kevin, and what is cleared stays the same', async () => {
  const steps: Array<Record<string, unknown>> = [{ user_action: 'Pick a plan' }, { options: ['A', 'B'] }, { kind: 'choice' }, { recommendation: 'A' }];
  for (const kevinStep of steps) {
    for (const [status, next] of [['done', 'ready'], ['cancelled', 'needs_spec']] as const) {
      const h = harness({ 'BULLPEN-62': { status }, 'BULLPEN-39': { status: 'blocked', blocker: waitsOn('BULLPEN-62', 'user'), kevinStep } });
      await h.run();
      assert.deepEqual(h.updates, [['BULLPEN-39', { status: next, blocker: null }]], `${Object.keys(kevinStep).join()} ${status}`);
    }
  }
});
