import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import type { TicketState } from '../clients/workbench.js';
import type { UsageTelemetry } from '../usage/pacer.js';
import { overviewView } from './overview.js';
import { createBlockedTicketCache, createTicketStatusCache } from './ticket-status-cache.js';

const NOW = new Date('2026-12-10T15:00:00Z');
const USAGE = { band: 'daytime' as const, windows: [], pausedUntil: undefined, pauseReason: undefined, lastDecision: undefined, telemetry: { state: 'normal' as const, detail: '' } };

function stateWith(status: string): TicketState {
  return { ticket: { id: 'X-1', status } as TicketState['ticket'], blocker: undefined };
}

test('BULLPEN-141: the stuck list leaves out tickets Workbench shows as done, cancelled, in review or ready again', () => {
  const db = openDatabase(':memory:');
  const insert = db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome, plain_title) VALUES (?, 'alpha', ?, 0, 'blocked', ?, ?, 'blocked', ?)");
  const at = '2026-12-10T14:00:00Z';
  for (const ticket of ['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'A-6']) insert.run(`run-${ticket}`, ticket, at, at, `Work on ${ticket}`);
  const statuses: Record<string, string> = { 'A-1': 'done', 'A-2': 'cancelled', 'A-3': 'review', 'A-4': 'ready', 'A-5': 'blocked' };
  const view = overviewView({ db, now: () => NOW, tz: 'America/Toronto', activeRuns: () => [], usage: () => USAGE, ticketStatus: (ticket) => statuses[ticket] }, { chat: false });
  assert.deepEqual(view.stuck.map((item) => item.line).sort(), ['Work on A-5', 'Work on A-6'], 'A-6 has no known status and stays listed');
});

test('BULLPEN-663: a ticket still waiting on Kevin or stuck stays listed after 50 other runs end', () => {
  const db = openDatabase(':memory:');
  const insert = db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome, plain_title) VALUES (?, 'alpha', ?, 0, ?, ?, ?, ?, ?)");
  const at = '2026-12-10T13:00:00Z';
  insert.run('run-wait', 'A-1', 'blocked', at, at, 'blocked', 'Waiting work');
  insert.run('run-stuck', 'A-2', 'blocked', at, at, 'blocked', 'Stuck work');
  appendEvent(db, new Redactor(), { actor: 'bullpen', kind: 'blocked', payload: { runId: 'run-wait', reason: 'Kevin must approve it', cause: 'user_input' } });
  const listed = (): string[][] => {
    const view = overviewView({ db, now: () => NOW, tz: 'America/Toronto', activeRuns: () => [], usage: () => USAGE, ticketStatus: (ticket) => (['A-1', 'A-2'].includes(ticket) ? 'blocked' : 'done') }, { chat: true });
    return [view.waiting, view.stuck].map((items) => items.map((item) => item.line));
  };
  assert.deepEqual(listed(), [['Waiting work'], ['Stuck work']], 'before the other runs');
  insert.run('run-release', 'A-2', 'blocked', '2026-12-10T13:30:00Z', '2026-12-10T13:30:00Z', 'blocked', 'Finished, waiting');
  appendEvent(db, new Redactor(), { actor: 'bullpen', kind: 'blocked', payload: { runId: 'run-release', reason: 'merged', cause: 'release', shipsOnRelease: true } });
  assert.deepEqual(listed(), [['Waiting work'], []], 'BENCH-441: a release wait is neither stuck nor waiting on Kevin');
  insert.run('run-stuck-again', 'A-2', 'blocked', '2026-12-10T13:45:00Z', '2026-12-10T13:45:00Z', 'blocked', 'Stuck work');
  appendEvent(db, new Redactor(), { actor: 'bullpen', kind: 'blocked', payload: { runId: 'run-stuck-again', reason: 'claims it merged', cause: 'dependency' } });
  assert.deepEqual(listed(), [['Waiting work'], ['Stuck work']], 'BENCH-441: an unverified merge claim stays listed as stuck');
  const later = '2026-12-10T14:00:00Z';
  for (let run = 0; run < 50; run += 1) insert.run(`run-done-${run}`, `B-${run}`, 'done', later, later, 'done', 'Finished work');
  assert.deepEqual(listed(), [['Waiting work'], ['Stuck work']], 'after 50 other runs');
});

test('BULLPEN-663: older tickets are listed from one read of the blocked list, never while their status is unknown', async () => {
  const db = openDatabase(':memory:');
  const insert = db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome, plain_title) VALUES (?, 'alpha', ?, 0, ?, ?, ?, ?, ?)");
  const ended = (id: string, ticket: string, status: string, at: string): unknown => insert.run(id, ticket, status, at, at, status, `Work on ${ticket}`);
  for (const ticket of ['A-1', 'A-2', 'A-3']) ended(`run-${ticket}`, ticket, 'blocked', '2026-12-10T12:00:00Z');
  ended('run-A-3-again', 'A-3', 'done', '2026-12-10T13:00:00Z');
  for (let run = 0; run < 50; run += 1) ended(`run-done-${run}`, `B-${run}`, 'done', '2026-12-10T14:00:00Z');
  let reads = 0;
  const older = createBlockedTicketCache(async () => { reads += 1; return [{ id: 'A-1' }, { id: 'A-3' }]; }, () => NOW, () => undefined);
  const stuck = (): string[] => overviewView({ db, now: () => NOW, tz: 'America/Toronto', activeRuns: () => [], usage: () => USAGE, ticketStatus: (ticket, recent) => (recent ? undefined : older.statusOf(ticket)) }, { chat: false }).stuck.map((item) => item.line);
  assert.deepEqual(stuck(), [], 'no old ticket is called stuck before Workbench answers');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(stuck(), ['Work on A-1'], 'A-2 is no longer blocked and the last run of A-3 ended well');
  assert.equal(reads, 1);
});

test('BULLPEN-141: the status cache reports unknown at first, fills from one background read, and reads again after its TTL', async () => {
  let clock = NOW;
  let reads = 0;
  const cache = createTicketStatusCache(async () => { reads += 1; return stateWith('done'); }, () => clock, () => undefined);
  assert.equal(cache.statusOf('X-1'), undefined);
  assert.equal(cache.statusOf('X-1'), undefined, 'a second look while the read is out starts no second read');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1);
  assert.equal(cache.statusOf('X-1'), 'done');
  assert.equal(reads, 1, 'fresh: no read');
  clock = new Date(NOW.getTime() + 61_000);
  assert.equal(cache.statusOf('X-1'), 'done', 'stale value still served while it refreshes');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 2);
});

test('BULLPEN-141: an unreadable ticket stays unknown and the error is reported once', async () => {
  const errors: unknown[] = [];
  const cache = createTicketStatusCache(async () => { throw new Error('workbench down'); }, () => NOW, (error) => errors.push(error));
  assert.equal(cache.statusOf('X-1'), undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cache.statusOf('X-1'), undefined);
  assert.equal(errors.length, 1);
});

test('BULLPEN-259: the overview pacer line shows the normal, degraded and exhausted usage states', () => {
  const full = 'Usage limit reached (five_hour at 100%): new subscription runs wait for the reset.';
  const cases: [UsageTelemetry['state'], string, string][] = [['normal', '', 'Working normally.'], ['degraded', 'x', 'Usage readings missing: running carefully, fewer at once, important work first.'], ['exhausted', full, full]];
  for (const [state, detail, expected] of cases) {
    const usage = { ...USAGE, telemetry: { state, detail } };
    assert.equal(overviewView({ db: openDatabase(':memory:'), now: () => NOW, tz: 'America/Toronto', activeRuns: () => [], usage: () => usage, ticketStatus: () => undefined }, { chat: false }).pacer, expected, state);
  }
});

test('BULLPEN-411: the overview pacer line names the weekday when the pause ends on a later local day', () => {
  const cases: [string, string, string, string][] = [
    ['a pause ending days later names its weekday', '2026-12-10T15:00:00Z', '2026-12-14T15:00:00Z', 'Paused until Mon 10:00 AM (Toronto time): seven_day rejected.'],
    ['the configured time zone decides whether the pause crosses midnight', '2026-12-11T04:00:00Z', '2026-12-11T05:01:00Z', 'Paused until Fri 12:01 AM (Toronto time): seven_day rejected.'],
  ];
  for (const [name, now, pausedUntil, expected] of cases) {
    const usage = { ...USAGE, pausedUntil: Date.parse(pausedUntil) / 1000, pauseReason: 'seven_day rejected' };
    const view = overviewView({ db: openDatabase(':memory:'), now: () => new Date(now), tz: 'America/Toronto', activeRuns: () => [], usage: () => usage, ticketStatus: () => undefined }, { chat: false });
    assert.equal(view.pacer, expected, name);
  }
});
