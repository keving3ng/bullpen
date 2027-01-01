import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchClient, WorkbenchTaskDetail } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { inferredWaitsOf } from '../store/inferred-edges.js';
import { createOrderingSweeper, ticketScope } from './inferred-order.js';
import type { OrderingWorkbench } from './inferred-order.js';

const project = (name: string, workbenchProject = name): ProjectConfig => ({
  name, kind: 'code', workbenchProject, repo: `https://example.invalid/${name}.git`, testCommand: ['npm', 'test'], deploy: { kind: 'none' }, healthUrl: 'https://example.invalid/',
});
const PROJECTS = [project('pour'), project('workbench', 'bench')];

interface Spec {
  description?: string;
  status?: string;
  priority?: number;
  dependsOn?: string[];
  projectId?: string;
  claimActive?: boolean;
}

function harness(specs: Record<string, Spec>) {
  const tasks = new Map<string, WorkbenchTaskDetail>(Object.entries(specs).map(([id, spec]) => [id, {
    id, projectId: spec.projectId ?? 'pour', title: id, description: spec.description ?? '', acceptance: '', status: spec.status ?? 'ready', version: 1, labels: [],
    priority: spec.priority ?? 2, createdBy: 'human', createdAt: 1, claimActive: spec.claimActive ?? false, workType: '', dependsOn: spec.dependsOn ?? [], externalSource: false,
  }]));
  const patches: Array<[string, unknown]> = [];
  const comments: string[] = [];
  const labels: unknown[] = [];
  const get = (id: string): WorkbenchTaskDetail => {
    const task = tasks.get(id);
    if (task === undefined) throw new Error(`no task ${id}`);
    return task;
  };
  const workbench: OrderingWorkbench & Pick<WorkbenchClient, 'comment'> = {
    async listTasks(projectId) {
      return [...tasks.values()].filter((task) => task.projectId === projectId && !['done', 'cancelled'].includes(task.status));
    },
    async getTicket(id) {
      return get(id);
    },
    async updateTicket(id, version, patch) {
      const task = get(id);
      assert.equal(version, task.version, `${id}: PATCH names the current version`);
      patches.push([id, patch['depends_on']]);
      if ('inferred_dependencies' in patch) labels.push([id, patch['inferred_dependencies']]);
      const next = { ...task, version: task.version + 1, dependsOn: patch['depends_on'] as string[] };
      tasks.set(id, next);
      return next;
    },
    async comment(id, body) {
      comments.push(`${id}: ${body}`);
    },
  };
  const db = openDatabase(':memory:');
  const sweep = createOrderingSweeper({ db, redactor: new Redactor(), projects: PROJECTS, workbench, now: () => new Date('2026-12-22T21:00:00Z') });
  const events = () => listEvents(db, 0, 1000).filter((event) => event.kind === 'inferred_order').map((event) => [event.ticket, event.payload['result']]);
  return { db, tasks, patches, comments, labels, sweep, events, set: (id: string, change: Partial<WorkbenchTaskDetail>) => tasks.set(id, { ...get(id), ...change }) };
}

test('BULLPEN-318: a ticket\'s scope is the files it names; a test file and its source are one module; vague or sweeping text is ambiguous', () => {
  const many = Array.from({ length: 9 }, (_, index) => `src/m${index}.ts`).join(' ');
  const cases: [string, string | string[]][] = [
    ['Edit src/scheduler/heartbeat.ts and src/scheduler/heartbeat.test.ts.', ['src/scheduler/heartbeat']],
    ['See ./web/app.ts, then https://example.invalid/docs/page.html', ['web/app']],
    ['Likely in heartbeat.ts somewhere', 'ambiguous'],
    ['Everything under src/scheduler/ or src/**/*.ts', 'ambiguous'],
    [many, 'ambiguous'],
    ['Make Node.js faster, no files named', 'none'],
  ];
  for (const [text, expected] of cases) {
    const scope = ticketScope({ title: '', description: text, acceptance: '' });
    assert.deepEqual(scope.kind === 'files' ? [...scope.modules.keys()] : scope.kind, expected, text);
  }
});

test('BULLPEN-318: a Ready ticket overlapping a claimed one gets one inferred edge with a reason; unrelated, P0 and ambiguous ones get none, and ambiguous ones are logged once', async () => {
  const h = harness({
    'P-1': { priority: 1, status: 'in_progress', claimActive: true, description: 'Change src/scheduler/heartbeat.ts' },
    'P-2': { priority: 2, description: 'Also touches src/scheduler/heartbeat.test.ts and src/app.ts', dependsOn: ['P-50'] },
    'P-3': { priority: 2, description: 'Only web/style.css' },
    'P-4': { priority: 0, description: 'Urgent fix in src/app.ts' },
    'P-5': { priority: 3, description: 'Something in heartbeat.ts' },
    'P-50': { status: 'blocked', description: 'prerequisite' },
  });
  await h.sweep();
  await h.sweep();
  assert.deepEqual(h.patches, [['P-2', ['P-50', 'P-1']]]);
  assert.deepEqual([...inferredWaitsOf(h.db, 'P-2')], ['P-1']);
  assert.deepEqual(h.labels, [['P-2', [{ id: 'P-1', reason: 'P-2 waits for P-1: both name src/scheduler/heartbeat.test.ts' }]]], 'BULLPEN-621: the edge is labelled on the ticket');
  assert.deepEqual(h.comments, [], 'BULLPEN-621: and no note is posted');
  assert.deepEqual(h.events(), [['P-5', 'ambiguous'], ['P-2', 'added']]);
});

test('BULLPEN-478: Ready tickets wait only on a claimed ticket, never on each other or on an unclaimed one', async () => {
  const h = harness({
    'P-1': { priority: 1, description: 'src/a.ts and src/b.ts' },
    'P-2': { priority: 3, status: 'in_progress', claimActive: true, description: 'src/a.ts' },
    'P-3': { priority: 2, description: 'src/b.ts' },
    'P-4': { priority: 2, status: 'review', description: 'src/b.ts' },
    'P-5': { priority: 2, status: 'in_progress', description: 'src/b.ts' },
  });
  await h.sweep();
  assert.deepEqual(h.patches, [['P-1', ['P-2']]]);
});

test('BULLPEN-318: an edge is never added when it would close a cycle, directly or through tickets outside the queue', async () => {
  const cases: [string, Record<string, Spec>][] = [
    ['direct', { 'P-1': { priority: 1, description: 'src/a.ts', dependsOn: ['P-2'] }, 'P-2': { priority: 2, status: 'in_progress', claimActive: true, description: 'src/a.ts' } }],
    ['through a blocked ticket', {
      'P-1': { priority: 1, description: 'src/a.ts', dependsOn: ['P-9'] }, 'P-9': { status: 'blocked', dependsOn: ['P-2'] }, 'P-2': { priority: 2, status: 'in_progress', claimActive: true, description: 'src/a.ts' },
    }],
    ['BULLPEN-858: the running ticket depends on the ready one', {
      'P-1': { priority: 1, description: 'src/a.ts' }, 'P-2': { priority: 2, status: 'in_progress', claimActive: true, description: 'src/a.ts', dependsOn: ['P-1'] },
    }],
    ['BULLPEN-858: the running ticket depends on the ready one through another', {
      'P-1': { priority: 1, description: 'src/a.ts' }, 'P-9': { status: 'blocked', dependsOn: ['P-1'] }, 'P-2': { priority: 2, status: 'in_progress', claimActive: true, description: 'src/a.ts', dependsOn: ['P-9'] },
    }],
  ];
  for (const [name, specs] of cases) {
    const h = harness(specs);
    await h.sweep();
    assert.deepEqual(h.patches, [], name);
  }
});

test('BULLPEN-318: an inferred edge clears when the earlier ticket is done or cancelled; real prerequisites stay, and an edge removed by hand is not re-added', async () => {
  for (const status of ['done', 'cancelled', 'ready', 'blocked']) {
    const h = harness({ 'P-1': { priority: 1, status: 'in_progress', claimActive: true, description: 'src/a.ts' }, 'P-2': { priority: 2, description: 'src/a.ts', dependsOn: ['P-50'] }, 'P-50': { status: 'blocked' } });
    await h.sweep();
    await h.sweep();
    assert.equal(h.patches.length, 1, `${status}: still running, the edge stays`);
    h.set('P-1', { status, claimActive: false });
    await h.sweep();
    assert.deepEqual(h.patches.at(-1), ['P-2', ['P-50']], status);
    assert.equal(inferredWaitsOf(h.db, 'P-2').size, 0, status);
    assert.equal(h.comments.length, 0, `BENCH-344: ${status}: neither the edge nor its removal posts a comment`);
    assert.deepEqual(h.events().at(-1), ['P-2', 'cleared'], status);
  }
  const h = harness({ 'P-1': { priority: 1, status: 'in_progress', claimActive: true, description: 'src/a.ts' }, 'P-2': { priority: 2, description: 'src/a.ts' } });
  await h.sweep();
  h.set('P-2', { dependsOn: [] });
  await h.sweep();
  assert.equal(h.patches.length, 1, 'removed by hand: not added again');
  h.set('P-1', { status: 'ready', claimActive: false });
  await h.sweep();
  h.set('P-1', { status: 'in_progress', claimActive: true });
  await h.sweep();
  assert.equal(h.patches.length, 1, 'BULLPEN-478: still not added after the claim drops and returns');
  const two = harness({ 'P-1': { priority: 1, status: 'in_progress', claimActive: true, description: 'src/a.ts' }, 'P-2': { priority: 1, status: 'in_progress', claimActive: true, description: 'src/b.ts' }, 'P-3': { priority: 2, description: 'src/a.ts src/b.ts' } });
  await two.sweep();
  two.set('P-1', { status: 'done', claimActive: false });
  two.set('P-2', { status: 'done', claimActive: false });
  await two.sweep();
  assert.deepEqual(two.patches.slice(-2), [['P-3', ['P-2']], ['P-3', []]], 'two edges cleared in one beat: each PATCH reads the list as it is now');
});

test('BULLPEN-319: promoting a ticket to P0 clears its inferred edges while the earlier ticket still runs, and keeps real prerequisites', async () => {
  const running = { priority: 1, status: 'in_progress', claimActive: true };
  const cases: [string, string, string[], string][] = [
    ['guessed from the files alone', 'src/a.ts', ['POUR-50'], 'cleared'],
    ['the ticket says it depends on it', 'src/a.ts. Depends on POUR-1.', ['POUR-50', 'POUR-1'], 'kept_as_prerequisite'],
  ];
  for (const [name, description, dependsOn, result] of cases) {
    const h = harness({ 'POUR-1': { ...running, description: 'src/a.ts' }, 'POUR-2': { priority: 2, description, dependsOn: ['POUR-50'] }, 'POUR-3': { priority: 2, description: 'src/a.ts' }, 'POUR-50': { status: 'blocked' } });
    await h.sweep();
    assert.deepEqual(h.tasks.get('POUR-2')?.dependsOn, ['POUR-50', 'POUR-1'], name);
    h.set('POUR-2', { priority: 0 });
    const posted = h.comments.length;
    await h.sweep();
    await h.sweep();
    assert.equal(h.comments.length, posted, `BENCH-344: ${name}: the removal posts no comment`);
    assert.deepEqual(h.tasks.get('POUR-2')?.dependsOn, dependsOn, name);
    assert.equal(inferredWaitsOf(h.db, 'POUR-2').size, 0, name);
    assert.deepEqual(h.events().filter(([ticket]) => ticket === 'POUR-2'), [['POUR-2', 'added'], ['POUR-2', result]], name);
    assert.deepEqual(h.tasks.get('POUR-3')?.dependsOn, ['POUR-1'], `${name}: a ticket that is not P0 keeps waiting`);
  }
});

test('BULLPEN-319: a Ready ticket that names the same file as a running P0 waits for it, so their edits land one after the other', async () => {
  const h = harness({ 'P-1': { priority: 0, status: 'in_progress', claimActive: true, description: 'src/a.ts' }, 'P-2': { priority: 1, description: 'src/a.ts' }, 'P-3': { priority: 0, description: 'src/a.ts' } });
  await h.sweep();
  assert.deepEqual(h.patches, [['P-2', ['P-1']]]);
});

test('BULLPEN-318: tickets of a protected project other than Bullpen are never edited', async () => {
  const h = harness({ 'B-1': { projectId: 'bench', priority: 1, status: 'in_progress', claimActive: true, description: 'src/a.ts' }, 'B-2': { projectId: 'bench', priority: 2, description: 'src/a.ts' } });
  await h.sweep();
  assert.deepEqual(h.patches, []);
});
