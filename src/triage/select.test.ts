import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchProject, WorkbenchTaskDetail } from '../clients/workbench.js';
import { UNDECIDED_ACTION, UNDECIDED_LABEL } from './decision.js';
import { gatherOpenTickets, oldestBatch, ticketTextFingerprint, TRIAGE_EVERY_TICKET_SINCE, triageCandidates } from './select.js';
import type { TriageListing } from './select.js';

function task(id: string, createdAt: number, overrides: Partial<WorkbenchTaskDetail> = {}): WorkbenchTaskDetail {
  return {
    id, projectId: 'pour', title: id, description: '', acceptance: '', status: 'needs_spec', version: 1, labels: [], priority: 2,
    createdAt, claimActive: false, workType: 'planned', dependsOn: [], createdBy: 'human', externalSource: false, ...overrides,
  };
}

test('a batch takes unclaimed needs_spec tickets across projects, oldest first, ties by id', () => {
  const batch = oldestBatch(triageCandidates([
    { projectId: 'pour', open: [task('POUR-3', 30), task('POUR-1', 10), task('POUR-2', 5, { status: 'ready' }), task('POUR-4', 1, { claimActive: true })] },
    { projectId: 'infra', open: [task('INFRA-9', 20), task('INFRA-2', 30)] },
  ], new Set()), 10);
  assert.deepEqual(batch.map((candidate) => [candidate.projectId, candidate.ticket.id]), [
    ['pour', 'POUR-1'], ['infra', 'INFRA-9'], ['infra', 'INFRA-2'], ['pour', 'POUR-3'],
  ]);
});

test('BULLPEN-232: every new open ticket is triaged, Ready ones included, once; the backlog and worked tickets are not', () => {
  const since = TRIAGE_EVERY_TICKET_SINCE;
  const cases: Array<[Partial<WorkbenchTaskDetail>, ReadonlySet<string>, boolean, string]> = [
    [{ status: 'ready', createdAt: since }, new Set(), true, 'Ready, created at the cutover: triaged'],
    [{ status: 'ready', createdAt: since + 60 }, new Set(), true, 'Ready, created after the cutover: triaged'],
    [{ status: 'ready', createdAt: since - 1 }, new Set(), false, 'backlog: created before the cutover'],
    [{ status: 'ready', createdAt: 0 }, new Set(), false, 'no creation time reads as backlog'],
    [{ status: 'ready', createdAt: since + 60 }, new Set(['POUR-1']), false, 'already triaged once'],
    [{ status: 'ready', createdAt: since + 60, claimActive: true }, new Set(), false, 'claimed: being worked'],
    [{ status: 'in_progress', createdAt: since + 60 }, new Set(), false, 'another status: someone is handling it'],
    [{ status: 'ready', createdAt: since + 60, labels: ['unreachable-item', 'human-step'] }, new Set(), false, 'BULLPEN-204: an item no agent can reach is never triaged, so Tess asks Kevin nothing about it'],
    [{ status: 'needs_spec', createdAt: since - 1 }, new Set(['POUR-1']), true, 'needs_spec: always, even old or triaged before'],
  ];
  for (const [overrides, triaged, expected, label] of cases) {
    const candidates = triageCandidates([{ projectId: 'pour', open: [task('pour-1', 0, overrides)] }], triaged);
    assert.equal(candidates.length === 1, expected, label);
  }
});

test('a ticket Tess could not decide is looked at again only once its text has changed, and never while it waits on someone else', () => {
  const since = TRIAGE_EVERY_TICKET_SINCE;
  const tessBlocker = { cause: 'verification', reason: 'x', resolutionOwner: 'agent', resolutionAction: UNDECIDED_ACTION };
  const kevinBlocker = { cause: 'user_input', reason: 'x', resolutionOwner: 'user', resolutionAction: 'Answer' };
  const unchanged = task('pour-1', 0, { status: 'blocked', labels: [UNDECIDED_LABEL], version: 4, createdAt: since + 60, listedBlocker: tessBlocker, description: 'Export rows.' });
  const edited = task('pour-2', 0, { status: 'blocked', labels: [UNDECIDED_LABEL], version: 9, createdAt: since + 60, listedBlocker: tessBlocker, description: 'Export rows as CSV.' });
  const undecided = new Map([['POUR-1', ticketTextFingerprint(unchanged)], ['POUR-2', ticketTextFingerprint(task('pour-2', 0, { description: 'Export rows.' }))]]);
  const open = [
    { ...unchanged, version: 9 },
    edited,
    task('pour-4', 0, { status: 'blocked', labels: [UNDECIDED_LABEL], version: 9, createdAt: since + 60, listedBlocker: kevinBlocker }),
    task('pour-3', 0, { status: 'ready', labels: [UNDECIDED_LABEL], version: 9, createdAt: since + 60 }),
  ];
  const ids = triageCandidates([{ projectId: 'pour', open }], new Set(['POUR-3']), since, undecided).map((candidate) => candidate.ticket.id);
  assert.deepEqual(ids, ['pour-2'], 'pour-1 has the same text, a moved version only; pour-2 was edited; pour-3 is not blocked; pour-4 waits on Kevin');
});

test('a needs-spec ticket with unreadable labels is not re-triaged on every run: only once its text changes or its labels read', () => {
  const since = TRIAGE_EVERY_TICKET_SINCE;
  const parked = task('pour-1', 0, { status: 'needs_spec', labelsUnreadable: true, description: 'Export rows.', createdAt: since + 60 });
  const parkedAt = new Map([['POUR-1', ticketTextFingerprint(parked)]]);
  const count = (ticket: WorkbenchTaskDetail, map: ReadonlyMap<string, string>): number =>
    triageCandidates([{ projectId: 'pour', open: [ticket] }], new Set(), since, map).length;
  assert.equal(count(parked, parkedAt), 0, 'same text, labels still unreadable: not looked at again');
  assert.equal(count({ ...parked, description: 'Export rows as CSV.' }, parkedAt), 1, 'text changed: looked at again');
  assert.equal(count({ ...parked, labelsUnreadable: undefined }, parkedAt), 1, 'labels readable again: decided on the next run');
});

test('a ticket Tess already decided is not asked again when its block expires back to ready', () => {
  const since = TRIAGE_EVERY_TICKET_SINCE;
  const expired = task('pour-7', 0, { status: 'ready', createdAt: since + 60, labels: ['needs-kevin'] });
  const triaged = new Set(['POUR-7']);
  assert.equal(triageCandidates([{ projectId: 'pour', open: [expired] }], triaged, since).length, 0, 'an expired block is not a reason to ask again');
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

test('BENCH-309: a Ready ticket left with the question label by a crash is triaged again, even after an earlier triage', () => {
  const stranded = task('POUR-1', 0, { status: 'ready', labels: ['question-pending'] });
  assert.equal(triageCandidates([{ projectId: 'pour', open: [stranded] }], new Set(['POUR-1'])).length, 1);
});
