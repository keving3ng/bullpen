import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TicketBlocker } from './clients/workbench.js';
import { currentWaitRows, groupStaleWaits, STALE_WAIT_DAYS, type WaitRow } from './stale-waits.js';
import { openDatabase } from './store/db.js';
import { Redactor } from './store/redact.js';
import { appendEvent } from './store/events.js';
import type { WorkbenchTaskDetail } from './clients/workbench.js';

const NOW = new Date('2026-12-22T00:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number): Date => new Date(NOW.getTime() - days * DAY);
const blocker = (cause: string, owner?: string): TicketBlocker => ({ cause, reason: `${cause} reason`, ...(owner === undefined ? {} : { resolutionOwner: owner }) });

test('BULLPEN-258: waits older than the staleness threshold are grouped by cause and owner, oldest first, one entry per group', () => {
  const rows: WaitRow[] = [
    { ticket: 'B-2', blocker: blocker('user_input', 'user'), blockedSince: daysAgo(5) },
    { ticket: 'B-1', blocker: blocker('user_input', 'user'), blockedSince: daysAgo(4) },
    { ticket: 'B-3', blocker: blocker('external_system', 'agent'), blockedSince: daysAgo(STALE_WAIT_DAYS + 1) },
    { ticket: 'B-4', blocker: blocker('user_input', 'user'), blockedSince: daysAgo(STALE_WAIT_DAYS - 1) },
  ];
  const groups = groupStaleWaits(rows, NOW);
  assert.deepEqual(groups.map((g) => [g.cause, g.owner, g.tickets, g.oldestDays]), [
    ['user_input', 'user', ['B-1', 'B-2'], 5],
    ['external_system', 'agent', ['B-3'], 4],
  ]);
});

test('BULLPEN-258: a wait with no owner is flagged, and a wait with no recorded block time is reported as inconclusive', () => {
  const groups = groupStaleWaits([
    { ticket: 'B-9', blocker: blocker('other'), blockedSince: daysAgo(10) },
    { ticket: 'B-8', blocker: undefined, blockedSince: undefined },
  ], NOW);
  const other = groups.find((g) => g.cause === 'other');
  const unknown = groups.find((g) => g.cause === 'unknown');
  assert.equal(other?.missingOwner, true);
  assert.equal(other?.inconclusive, false);
  assert.equal(unknown?.inconclusive, true);
  assert.equal(unknown?.oldestDays, undefined);
});

test('BULLPEN-258 (review): a wait with no recorded block time does not hide an aged wait of the same cause and owner', () => {
  const groups = groupStaleWaits([
    { ticket: 'B-1', blocker: blocker('user_input', 'user'), blockedSince: daysAgo(10) },
    { ticket: 'B-2', blocker: blocker('user_input', 'user'), blockedSince: undefined },
  ], NOW);
  assert.equal(groups.length, 2);
  const aged = groups.find((g) => !g.inconclusive);
  assert.deepEqual([aged?.tickets, aged?.oldestDays], [['B-1'], 10]);
});

function task(id: string, status: string, listedBlocker: TicketBlocker | null): WorkbenchTaskDetail {
  return { id, status, listedBlocker } as unknown as WorkbenchTaskDetail;
}

test('BULLPEN-258: a project that cannot be listed is left out and reported; blocked tickets with no Bullpen block event have no recorded time', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  appendEvent(db, redactor, { actor: 'bullpen', kind: 'blocked', ticket: 'B-1', payload: {} });
  const reported: string[] = [];
  const rows = await currentWaitRows({
    db,
    projects: [{ workbenchProject: 'alpha' }, { workbenchProject: 'beta' }],
    listTasks: async (projectId) => {
      if (projectId === 'beta') throw new Error('workbench down');
      return [task('B-1', 'blocked', blocker('user_input', 'user')), task('B-2', 'in_progress', null)];
    },
    onError: (message) => reported.push(message),
  });
  assert.deepEqual(rows.map((row) => row.ticket), ['B-1']);
  assert.equal(rows[0]?.blockedSince instanceof Date, true);
  assert.equal(reported.length, 1);
  assert.match(reported[0] ?? '', /beta could not be listed/);
  const paused: string[] = [];
  const pausedRows = await currentWaitRows({
    db,
    projects: [{ workbenchProject: 'alpha' }, { workbenchProject: 'paused' }],
    inactiveProjects: async () => new Set(['paused']),
    listTasks: async (projectId) => {
      paused.push(projectId);
      return [task('B-1', 'blocked', blocker('user_input', 'user'))];
    },
    onError: () => undefined,
  });
  assert.deepEqual(paused, ['alpha']);
  const shared: string[] = [];
  const sharedRows = await currentWaitRows({
    db,
    projects: [{ workbenchProject: 'alpha' }, { workbenchProject: 'alpha' }],
    listTasks: async (projectId) => {
      shared.push(projectId);
      return [task('B-1', 'blocked', blocker('user_input', 'user'))];
    },
    onError: () => undefined,
  });
  assert.deepEqual(shared, ['alpha']);
  assert.deepEqual(sharedRows.map((row) => row.ticket), ['B-1']);
  assert.equal(pausedRows.length, 1);
  const noEvent = await currentWaitRows({
    db,
    projects: [{ workbenchProject: 'alpha' }],
    listTasks: async () => [task('B-3', 'blocked', null)],
    onError: () => undefined,
  });
  assert.equal(noEvent[0]?.blockedSince, undefined);
});
