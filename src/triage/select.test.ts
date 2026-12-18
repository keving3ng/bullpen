import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchProject, WorkbenchTaskDetail } from '../clients/workbench.js';
import { gatherOpenTickets, oldestBatch, TRIAGE_BATCH_SIZE, TRIAGE_EVERY_TICKET_SINCE, triageCandidates } from './select.js';
import type { TriageListing } from './select.js';

function task(id: string, createdAt: number, overrides: Partial<WorkbenchTaskDetail> = {}): WorkbenchTaskDetail {
  return {
    id, projectId: 'pour', title: id, description: '', acceptance: '', status: 'needs_spec', version: 1, labels: [], priority: 2,
    createdAt, claimActive: false, workType: 'planned', dependsOn: [], createdBy: 'human', externalSource: false, ...overrides,
  };
}

function pickBatch(projects: Parameters<typeof triageCandidates>[0], size: number): ReturnType<typeof oldestBatch> {
  return oldestBatch(triageCandidates(projects, new Set()), size);
}

test('a batch takes unclaimed needs_spec tickets across projects, oldest first, ties by id', () => {
  const batch = pickBatch([
    { projectId: 'pour', open: [task('POUR-3', 30), task('POUR-1', 10), task('POUR-2', 5, { status: 'ready' }), task('POUR-4', 1, { claimActive: true })] },
    { projectId: 'infra', open: [task('INFRA-9', 20), task('INFRA-2', 30)] },
  ], 10);
  assert.deepEqual(batch.map((candidate) => [candidate.projectId, candidate.ticket.id]), [
    ['pour', 'POUR-1'], ['infra', 'INFRA-9'], ['infra', 'INFRA-2'], ['pour', 'POUR-3'],
  ]);
});

test('BULLPEN-232: a Ready ticket is a candidate only when new, unclaimed and never triaged; the backlog is not swept up', () => {
  const since = TRIAGE_EVERY_TICKET_SINCE;
  const cases: Array<[Partial<WorkbenchTaskDetail>, ReadonlySet<string>, boolean, string]> = [
    [{ status: 'ready', createdAt: since }, new Set(), true, 'created at the cutover'],
    [{ status: 'ready', createdAt: since + 60 }, new Set(), true, 'created after the cutover'],
    [{ status: 'ready', createdAt: since - 1 }, new Set(), false, 'backlog: created before the cutover'],
    [{ status: 'ready', createdAt: 0 }, new Set(), false, 'no creation time reads as backlog'],
    [{ status: 'ready', createdAt: since + 60 }, new Set(['POUR-1']), false, 'already triaged once'],
    [{ status: 'ready', createdAt: since + 60, claimActive: true }, new Set(), false, 'claimed: being worked'],
    [{ status: 'in_progress', createdAt: since + 60 }, new Set(), false, 'someone is working it'],
    [{ status: 'blocked', createdAt: since + 60 }, new Set(), false, 'blocked by someone for a reason'],
    [{ status: 'needs_spec', createdAt: since - 1 }, new Set(['POUR-1']), true, 'needs_spec: always, even old or triaged before'],
  ];
  for (const [overrides, triaged, expected, label] of cases) {
    const candidates = triageCandidates([{ projectId: 'pour', open: [task('pour-1', 0, overrides)] }], triaged);
    assert.equal(candidates.length === 1, expected, label);
  }
});

test('gatherOpenTickets lists every Workbench project and reports one that fails without stopping', async () => {
  const listed: string[] = [];
  const listing: TriageListing = {
    async listProjects(): Promise<WorkbenchProject[]> {
      return [{ id: 'pour', name: 'Overpour', status: 'active' }, { id: 'bench', name: 'Bench', status: 'active' }, { id: 'infra', name: 'Infra', status: 'active' }];
    },
    async listTasks(projectId, status): Promise<WorkbenchTaskDetail[]> {
      listed.push(`${projectId}:${status}`);
      if (projectId === 'bench') throw new Error('bench down');
      return [task(`${projectId.toUpperCase()}-1`, 1)];
    },
  };
  const gathered = await gatherOpenTickets(listing);
  assert.deepEqual(listed, ['pour:active', 'bench:active', 'infra:active']);
  assert.deepEqual(gathered.projects.map((project) => project.projectId), ['pour', 'infra']);
  assert.deepEqual(gathered.failures.map((failure) => failure.projectId), ['bench']);
});

test('oldestBatch puts low-urgency (docs) projects after every other project, oldest first within each', () => {
  const candidates = triageCandidates([
    { projectId: 'tv', open: [task('TV-1', 1), task('TV-2', 2)] },
    { projectId: 'pour', open: [task('POUR-9', 50), task('POUR-1', 10)] },
  ], new Set());
  const low = new Set(['tv']);
  assert.deepEqual(oldestBatch(candidates, 10, low).map((candidate) => candidate.ticket.id), ['POUR-1', 'POUR-9', 'TV-1', 'TV-2']);
  assert.deepEqual(oldestBatch(candidates, 3, low).map((candidate) => candidate.ticket.id), ['POUR-1', 'POUR-9', 'TV-1']);
  assert.deepEqual(oldestBatch(candidates, 10).map((candidate) => candidate.ticket.id), ['TV-1', 'TV-2', 'POUR-1', 'POUR-9'], 'no low-urgency set: oldest first');
});
