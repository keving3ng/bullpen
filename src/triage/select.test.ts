import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchProject, WorkbenchTaskDetail } from '../clients/workbench.js';
import { needsSpecCandidates, gatherOpenTickets, oldestBatch, pickBatch, TRIAGE_BATCH_SIZE } from './select.js';
import type { TriageListing } from './select.js';

function task(id: string, createdAt: number, overrides: Partial<WorkbenchTaskDetail> = {}): WorkbenchTaskDetail {
  return {
    id, projectId: 'pour', title: id, description: '', acceptance: '', status: 'needs_spec', version: 1, labels: [], priority: 2,
    createdAt, claimActive: false, workType: 'planned', dependsOn: [], createdBy: 'human', externalSource: false, ...overrides,
  };
}

test('the batch size is 25', () => {
  assert.equal(TRIAGE_BATCH_SIZE, 25);
});

test('pickBatch takes unclaimed needs_spec tickets across projects, oldest first, ties by id', () => {
  const batch = pickBatch([
    { projectId: 'pour', open: [task('POUR-3', 30), task('POUR-1', 10), task('POUR-2', 5, { status: 'ready' }), task('POUR-4', 1, { claimActive: true })] },
    { projectId: 'infra', open: [task('INFRA-9', 20), task('INFRA-2', 30)] },
  ], 10);
  assert.deepEqual(batch.map((candidate) => [candidate.projectId, candidate.ticket.id]), [
    ['pour', 'POUR-1'], ['infra', 'INFRA-9'], ['infra', 'INFRA-2'], ['pour', 'POUR-3'],
  ]);
});

test('pickBatch stops at the batch size', () => {
  const open = Array.from({ length: 46 }, (_, index) => task(`POUR-${index}`, 1000 - index));
  const batch = pickBatch([{ projectId: 'pour', open }], TRIAGE_BATCH_SIZE);
  assert.equal(batch.length, 25);
  assert.equal(batch[0]?.ticket.id, 'POUR-45');
  assert.equal(batch[24]?.ticket.id, 'POUR-21');
});

test('gatherOpenTickets lists every Workbench project and reports one that fails without stopping', async () => {
  const listed: string[] = [];
  const listing: TriageListing = {
    async listProjects(): Promise<WorkbenchProject[]> {
      return [{ id: 'pour', name: 'Overpour' }, { id: 'bench', name: 'Bench' }, { id: 'infra', name: 'Infra' }];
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
  const candidates = needsSpecCandidates([
    { projectId: 'tv', open: [task('TV-1', 1), task('TV-2', 2)] },
    { projectId: 'pour', open: [task('POUR-9', 50), task('POUR-1', 10)] },
  ]);
  const low = new Set(['tv']);
  assert.deepEqual(oldestBatch(candidates, 10, low).map((candidate) => candidate.ticket.id), ['POUR-1', 'POUR-9', 'TV-1', 'TV-2']);
  assert.deepEqual(oldestBatch(candidates, 3, low).map((candidate) => candidate.ticket.id), ['POUR-1', 'POUR-9', 'TV-1']);
  assert.deepEqual(oldestBatch(candidates, 10).map((candidate) => candidate.ticket.id), ['TV-1', 'TV-2', 'POUR-1', 'POUR-9'], 'no low-urgency set: oldest first');
});
