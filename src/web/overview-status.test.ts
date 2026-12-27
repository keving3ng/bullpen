import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../store/db.js';
import type { TicketState } from '../clients/workbench.js';
import type { UsageTelemetry } from '../usage/pacer.js';
import { overviewView } from './overview.js';
import { createTicketStatusCache } from './ticket-status-cache.js';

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
