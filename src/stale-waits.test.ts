import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TicketBlocker } from './clients/workbench.js';
import { blockedSince, currentWaitRows, groupStaleWaits, STALE_WAIT_DAYS, type WaitRow } from './stale-waits.js';
import { createTicketEventReader, type TicketEvent } from './clients/workbench-events.js';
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

const seconds = (days: number): number => daysAgo(days).getTime() / 1000;
const event = (kind: string, body: unknown, days: number): TicketEvent => ({ kind, body: typeof body === 'string' ? body : JSON.stringify(body), createdAt: seconds(days) });
const blockedAt = (days: number): TicketEvent[] => [event('created', { status: 'ready' }, 30), event('updated', { status: 'blocked' }, days)];

test('BULLPEN-353: a block is dated from the ticket event that started the current block', () => {
  const cases: [string, TicketEvent[], number | undefined][] = [
    ['unblocked and blocked again outside Bullpen', [...blockedAt(20), event('updated', { status: 'ready' }, 10), event('updated', { status: 'blocked' }, 4)], 4],
    ['a blocker edit or an expiry check keeps the date', [...blockedAt(8), event('updated', { blocker: {} }, 5), event('block_expired', { to: 'blocked' }, 3), event('comment', 'status: ready', 2)], 8],
    ['claimed and released to blocked', [...blockedAt(9), event('claim_resumed', 'claim', 6), event('release', { status: 'blocked' }, 2)], 2],
    ['dependencies released, then blocked', [...blockedAt(9), event('dependencies_released', { from: 'blocked', to: 'ready' }, 6), event('updated', { status: 'blocked' }, 1)], 1],
    ['BULLPEN-773: closed by Workbench, then reopened as blocked', [...blockedAt(9), event('auto_done', { via: 'confirmed_release' }, 6), event('updated', { status: 'blocked' }, 1)], 1],
    ['created blocked', [event('created', { status: 'blocked' }, 7)], 7],
    ['results came due', [event('results_due', { from: 'waiting_for_results', to: 'blocked' }, 3)], 3],
    ['the last recorded state is not blocked', [...blockedAt(9), event('release', 'gave up', 2)], undefined],
    ['no events', [], undefined],
  ];
  for (const [name, events, days] of cases) assert.deepEqual(blockedSince(events), days === undefined ? undefined : daysAgo(days), name);
});

test('BULLPEN-353: the ticket event reader asks Workbench for whole event bodies', async () => {
  const asked: string[] = [];
  const read = createTicketEventReader({
    baseUrl: 'http://workbench/', agent: 'leon', token: 'token',
    fetch: async (url) => {
      asked.push(String(url));
      return new Response(JSON.stringify({ events: [{ kind: 'updated', body: '{"status":"blocked"}', created_at: seconds(2) }] }));
    },
  });
  assert.deepEqual(blockedSince(await read('B-1')), daysAgo(2));
  assert.deepEqual(asked, ['http://workbench/api/tasks/B-1?events=full']);
});

test('BULLPEN-258: a project that cannot be listed or a ticket that cannot be dated is reported; an undated ticket shows no age', async () => {
  const reported: string[] = [];
  const unlisted: string[] = [];
  const rows = await currentWaitRows({
    onUnlisted: (message) => unlisted.push(message),
    listEvents: async (ticket) => {
      if (ticket === 'B-3') throw new Error('no events');
      return blockedAt(5);
    },
    projects: [{ workbenchProject: 'alpha' }, { workbenchProject: 'beta' }],
    listTasks: async (projectId) => {
      if (projectId === 'beta') throw new Error('workbench down');
      return [task('B-1', 'blocked', blocker('user_input', 'user')), task('B-2', 'in_progress', null), task('B-3', 'blocked', null)];
    },
    onError: (message) => reported.push(message),
  });
  assert.deepEqual(rows.map((row) => [row.ticket, row.blockedSince]), [['B-1', daysAgo(5)], ['B-3', undefined]]);
  assert.equal(reported.length, 2);
  assert.deepEqual(unlisted, [reported[0]], 'BULLPEN-705: the brief learns a project was not read');
  assert.match(reported[0] ?? '', /beta could not be listed/);
  assert.match(reported[1] ?? '', /B-3 could not be dated/);
  const listed: string[] = [];
  const unpaused = await currentWaitRows({
    listEvents: async () => [],
    projects: [{ workbenchProject: 'alpha' }, { workbenchProject: 'alpha' }, { workbenchProject: 'paused' }],
    inactiveProjects: async () => new Set(['paused']),
    listTasks: async (projectId) => {
      listed.push(projectId);
      return [task('B-1', 'blocked', blocker('user_input', 'user'))];
    },
    onError: () => undefined,
  });
  assert.deepEqual(listed, ['alpha']);
  assert.deepEqual(unpaused.map((row) => row.ticket), ['B-1']);
});

test('BULLPEN-258: a wait whose check date has passed is reported at once, with its next action', () => {
  const overdue = { ...blocker('verification', 'agent'), resolutionAction: 'Check the release', checkAfter: daysAgo(1) };
  const later = { ...blocker('verification', 'agent'), checkAfter: daysAgo(-1) };
  const groups = groupStaleWaits([
    { ticket: 'B-5', blocker: overdue, blockedSince: daysAgo(1) },
    { ticket: 'B-6', blocker: later, blockedSince: daysAgo(1) },
    { ticket: 'B-7', blocker: { ...overdue, resolutionAction: 'Buy a domain' }, blockedSince: daysAgo(30) },
  ], NOW);
  assert.deepEqual(groups.map((g) => [g.tickets, g.overdue, g.oldestTicket, g.nextAction]), [[['B-5', 'B-7'], ['B-5', 'B-7'], 'B-7', 'Buy a domain']]);
});

test('BULLPEN-705: a check planned more than a day ahead is a planned hold, not a stale wait', () => {
  const planned = { ...blocker('custom', 'agent'), checkAfter: daysAgo(-5) };
  const near = { ...blocker('custom', 'agent'), checkAfter: daysAgo(-0.5) };
  const groups = groupStaleWaits([
    { ticket: 'B-8', blocker: planned, blockedSince: daysAgo(30) },
    { ticket: 'B-9', blocker: near, blockedSince: daysAgo(30) },
  ], NOW);
  assert.deepEqual(groups.map((g) => g.tickets), [['B-9']]);
});
