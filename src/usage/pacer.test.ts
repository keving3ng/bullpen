import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../store/db.js';
import { appendEvent, listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { decide, deadlineRunLimit, decideOffSubscription, Pacer, predictedRunCost } from './pacer.js';
import type { PacerDecision, PacerInput, RunLimits } from './pacer.js';
import { isSonnetNearLimit, nowSeconds } from './readings.js';
import type { UsageWindow, WindowReading } from './readings.js';
import { weeklyPaceLine } from './weekly-pace.js';

const TZ = 'America/Toronto';
const CONFIG_DEFAULT_LIMITS = { daytime: 3, sprint: 3 };
const DAYTIME = new Date('2026-12-01T17:00:00Z');
const MORNING = new Date('2026-12-01T13:00:00Z');
const OVERNIGHT = new Date('2026-12-02T05:00:00Z');
const HOUR_S = 3600;
const MINUTE_MS = 60_000;

function reading(window: UsageWindow, utilization: number, at: Date, extra: Partial<WindowReading> = {}): WindowReading {
  return {
    window,
    utilization,
    resetsAt: undefined,
    status: 'allowed',
    observedAt: at.toISOString(),
    source: 'coordinator',
    ...extra,
  };
}

function input(now: Date, overrides: Partial<PacerInput> = {}): PacerInput {
  return {
    now,
    tz: TZ,
    readings: [reading('five_hour', 0.1, now)],
    pausedUntil: undefined,
    predictedCost: 0.1,
    activeRuns: 0,
    priority: 2,
    recentPause: false,
    ...overrides,
  };
}

function pacerAt(db: DatabaseSync, now: Date): Pacer {
  return new Pacer({
    db,
    redactor: new Redactor(),
    tz: TZ,
    now: () => now,
    probe: undefined,
  });
}

test('daytime ceiling', () => {
  const readings = [reading('five_hour', 0.45, DAYTIME)];
  assert.deepEqual(decide(input(DAYTIME, { readings })), {
    allow: false,
    band: 'daytime',
    reason: 'daytime_reserve',
    retryAt: undefined,
  });
  assert.deepEqual(decide(input(OVERNIGHT, { readings: [reading('five_hour', 0.45, OVERNIGHT)] })), { allow: true, band: 'overnight' });
  assert.equal(
    decide(
      input(DAYTIME, {
        readings: [reading('five_hour', 0.375, DAYTIME)],
        predictedCost: 0.125,
      }),
    ).allow,
    true,
  );
  assert.equal(decide(input(MORNING, { readings: [reading('five_hour', 0.625, MORNING)] })).allow, false);
  assert.equal(decide(input(MORNING, { readings: [reading('five_hour', 0.5, MORNING)] })).allow, true);
});

test('a reading without resetsAt expires 30 min after it was observed', () => {
  const observed = DAYTIME;
  const warning = reading('five_hour', 0.2, observed, { status: 'allowed_warning' });
  const blocked = decide(input(new Date(observed.getTime() + 29 * MINUTE_MS), { readings: [warning] }));
  assert.equal(blocked.allow, false);
  assert.equal(blocked.allow === false && blocked.reason, 'usage_warning');
  const allowed = decide(input(new Date(observed.getTime() + 31 * MINUTE_MS), { readings: [warning] }));
  assert.equal(allowed.allow, true);
});

test('five-hour allowed_warning blocks until its resetsAt', () => {
  const resetsAt = nowSeconds(OVERNIGHT) + HOUR_S;
  const readings = [
    reading('five_hour', 0.1, OVERNIGHT, {
      status: 'allowed_warning',
      resetsAt,
    }),
  ];
  assert.deepEqual(decide(input(OVERNIGHT, { readings })), {
    allow: false,
    band: 'overnight',
    reason: 'usage_warning',
    retryAt: resetsAt,
  });
  const after = new Date((resetsAt + 1) * 1000);
  assert.deepEqual(
    decide(
      input(after, {
        readings: [readings[0] as WindowReading],
      }),
    ),
    { allow: true, band: 'overnight' },
  );
});

test('seven_day_opus 0.98 blocks overnight', () => {
  const resetsAt = nowSeconds(OVERNIGHT) + 2 * HOUR_S;
  const readings = [reading('five_hour', 0.1, OVERNIGHT), reading('seven_day_opus', 0.98, OVERNIGHT, { resetsAt })];
  assert.deepEqual(decide(input(OVERNIGHT, { readings })), {
    allow: false,
    band: 'overnight',
    reason: 'weekly_reserve',
    retryAt: resetsAt,
  });
  const high = [reading('five_hour', 0.1, DAYTIME), reading('seven_day', 0.85, DAYTIME)];
  assert.equal(decide(input(DAYTIME, { readings: high })).allow, false);
  const sonnet = [reading('five_hour', 0.1, DAYTIME), reading('seven_day_sonnet', 0.99, DAYTIME)];
  assert.equal(decide(input(DAYTIME, { readings: sonnet })).allow, true);
  for (const [utilization, status, near] of [[0.5, 'allowed', false], [0.8, 'allowed', true], [0.5, 'allowed_warning', true], [1, 'rejected', true]] as const) {
    assert.equal(isSonnetNearLimit([reading('seven_day_sonnet', utilization, DAYTIME, { status })]), near, `BULLPEN-450: ${status} ${utilization}`);
  }
  assert.equal(isSonnetNearLimit([reading('seven_day', 1, DAYTIME, { status: 'rejected' })]), false);
});

test('BULLPEN-259 (stale-pause deadlock): a usage pause that has already ended does not block one start that refreshes a stale reading', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pacer-stale-pause-'));
  const db = openDatabase(join(dir, 'bullpen.db'));
  try {
    const pauseEnded = nowSeconds(new Date(DAYTIME.getTime() - HOUR_S * 1000));
    db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'pacer', 'usage_pause', ?)").run(new Date(DAYTIME.getTime() - HOUR_S * 1000).toISOString(), JSON.stringify({ pausedUntil: pauseEnded, reason: 'five_hour rejected' }));
    const pacer = pacerAt(db, DAYTIME);
    pacer.observe([reading('five_hour', 0.1, new Date(DAYTIME.getTime() - 16 * MINUTE_MS))]);
    assert.equal((await pacer.admit({ priority: 1, activeRuns: 0 })).allow, true, 'an ended pause no longer counts as recent');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BULLPEN-259 (stale-pause deadlock): when a recorded pause still blocks a stale-reading start', async () => {
  const minutesBefore = (minutes: number): Date => new Date(DAYTIME.getTime() - minutes * MINUTE_MS);
  const cases: Array<[string, { ts: Date; payload: string }, boolean]> = [
    ['a pause with no reset, written 40 minutes ago, has ended', { ts: minutesBefore(40), payload: '{"resetsAt":null}' }, true],
    ['a pause with no reset, written 10 minutes ago, still counts', { ts: minutesBefore(10), payload: '{"resetsAt":null}' }, false],
    ['a pause whose payload cannot be read stays recent for the lookback', { ts: minutesBefore(60), payload: 'not json' }, false],
  ];
  for (const [name, pause, allowed] of cases) {
    const dir = mkdtempSync(join(tmpdir(), 'pacer-pause-end-'));
    const db = openDatabase(join(dir, 'bullpen.db'));
    try {
      db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'pacer', 'usage_pause', ?)").run(pause.ts.toISOString(), pause.payload);
      const pacer = pacerAt(db, DAYTIME);
      pacer.observe([reading('five_hour', 0.1, minutesBefore(16))]);
      assert.equal((await pacer.admit({ priority: 1, activeRuns: 0 })).allow, allowed, name);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('stale readings: daytime with active run → stale_usage; BULLPEN-257: a weekly-only plan uses any fresh reading', () => {
  const stale = [reading('five_hour', 0.1, new Date(DAYTIME.getTime() - 16 * MINUTE_MS))];
  const staleUsage = { allow: false, band: 'daytime', reason: 'stale_usage', retryAt: undefined };
  assert.deepEqual(decide(input(DAYTIME, { readings: stale, activeRuns: 1 })), staleUsage);
  assert.equal(decide(input(DAYTIME, { readings: stale, recentPause: true })).allow, false);
  assert.equal(decide(input(DAYTIME, { readings: stale })).allow, true);
  assert.equal(decide(input(DAYTIME, { readings: [] })).allow, true);
  assert.equal(decide(input(DAYTIME, { readings: [], recentPause: true })).allow, false);
  const overnightStale = [reading('five_hour', 0.1, new Date(OVERNIGHT.getTime() - HOUR_S * 1000))];
  assert.equal(decide(input(OVERNIGHT, { readings: overnightStale, activeRuns: 1, recentPause: true, limits: CONFIG_DEFAULT_LIMITS })).allow, true);
  const weekly = (at: Date, used = 0.5, age = 0) => [
    reading('seven_day', used, new Date(at.getTime() - age), { resetsAt: nowSeconds(at) + 3 * 24 * HOUR_S }),
  ];
  for (const at of [DAYTIME, MORNING]) {
    const decision = decide(input(at, { readings: weekly(at), activeRuns: 3 }));
    assert.equal(decision.allow === false && decision.reason, 'concurrency', at.toISOString());
  }
  assert.equal(decide(input(OVERNIGHT, { readings: weekly(OVERNIGHT), activeRuns: 1, limits: CONFIG_DEFAULT_LIMITS })).allow, true);
  assert.deepEqual(decide(input(DAYTIME, { readings: weekly(DAYTIME, 0.5, 16 * MINUTE_MS), activeRuns: 1 })), staleUsage);
  assert.equal(decide(input(DAYTIME, { readings: weekly(DAYTIME, 0.95) })).allow, false, 'the weekly pace still applies');
});

test('BULLPEN-259: stale or missing usage lowers concurrency, runs important work first and paces on the recorded-run estimate', () => {
  const SPRINT_DAY = new Date('2026-12-09T17:00:00Z');
  const staleAt = (at: Date, used = 0.1) => [reading('five_hour', used, new Date(at.getTime() - 16 * MINUTE_MS))];
  const ago = (minutes: number) => new Date(DAYTIME.getTime() - minutes * MINUTE_MS).toISOString();
  const starts = (count: number, minutesAgo = 1) => Array.from({ length: count }, () => ({ startedAt: ago(minutesAgo), endedAt: ago(minutesAgo - 0.5) }));
  const oldWeek = reading('seven_day', 0.9, new Date(DAYTIME.getTime() - 48 * HOUR_S * 1000), { resetsAt: nowSeconds(DAYTIME) + 72 * HOUR_S });
  const cases: [string, Partial<PacerInput> & { now: Date }, string | true][] = [
    ['overnight: two runs at most', { now: OVERNIGHT, readings: staleAt(OVERNIGHT), activeRuns: 2 }, 'stale_usage'],
    ['overnight: important work beside one run', { now: OVERNIGHT, readings: staleAt(OVERNIGHT), activeRuns: 1, limits: CONFIG_DEFAULT_LIMITS }, true],
    ['overnight: discretionary work only alone', { now: OVERNIGHT, readings: staleAt(OVERNIGHT), activeRuns: 1, priority: 3 }, 'stale_usage'],
    ['overnight: discretionary work waits after a pause', { now: OVERNIGHT, readings: staleAt(OVERNIGHT), recentPause: true, priority: 3 }, 'stale_usage'],
    ['daytime: discretionary work alone', { now: DAYTIME, readings: staleAt(DAYTIME), priority: 3 }, true],
    ['a sprint does not raise the limit', { now: SPRINT_DAY, readings: staleAt(SPRINT_DAY), activeRuns: 1, priority: 1 }, 'stale_usage'],
    ['stale 30% + two recorded runs + this run passes the daytime 50%', { now: DAYTIME, readings: staleAt(DAYTIME, 0.3), recentRuns: starts(2) }, 'daytime_reserve'],
    ['stale 30% + one recorded run fits', { now: DAYTIME, readings: staleAt(DAYTIME, 0.3), recentRuns: [...starts(1), ...starts(5, 400)] }, true],
    ['no reading and nine recorded runs: the hard ceiling stops P0 too', { now: DAYTIME, readings: [], recentRuns: starts(9), priority: 0 }, 'daytime_reserve'],
    ['a run in flight when the stale 30% was read still counts', { now: DAYTIME, readings: staleAt(DAYTIME, 0.3), recentRuns: [...starts(1), { startedAt: ago(60), endedAt: undefined }] }, 'daytime_reserve'],
    ['a fresh reading ignores recorded runs', { now: DAYTIME, readings: [reading('five_hour', 0.3, DAYTIME)], recentRuns: starts(9) }, true],
    ['a two-day-old weekly reading counts the ten runs since it: P0 stops at the hard ceiling', { now: DAYTIME, readings: [...staleAt(DAYTIME), oldWeek], recentRuns: starts(10, 24 * 60), priority: 0 }, 'weekly_reserve'],
  ];
  for (const [label, { now, ...overrides }, expected] of cases) {
    const decision = decide(input(now, overrides));
    assert.equal(decision.allow ? true : decision.reason, expected, label);
  }
});

test('BULLPEN-PACE-1 (review): a reading with no reset time charges every run since it was taken, not from 30 minutes later', () => {
  const at = (hoursAgo: number) => new Date(DAYTIME.getTime() - hoursAgo * HOUR_S * 1000);
  const recentRuns = Array.from({ length: 5 }, () => ({ startedAt: at(0.6).toISOString(), endedAt: at(0.6).toISOString() }));
  const fiveHour = reading('five_hour', 0, at(1));
  const verdict = decide(input(DAYTIME, { readings: [fiveHour], recentRuns }));
  assert.equal(verdict.allow, false, 'five runs after the reading count against the ceiling');
});

test('BULLPEN-PACE-1: with a stale reading whose window has since reset, runs from before the reset are not charged to the new window', () => {
  const at = (hoursAgo: number) => new Date(DAYTIME.getTime() - hoursAgo * HOUR_S * 1000);
  const ranBefore = (count: number, hoursAgo: number) => Array.from({ length: count }, () => ({ startedAt: at(hoursAgo).toISOString(), endedAt: at(hoursAgo - 0.1).toISOString() }));
  const fiveHour = reading('five_hour', 0.3, at(4), { resetsAt: nowSeconds(at(1)) });
  const week = reading('seven_day', 0.5, at(72), { resetsAt: nowSeconds(at(24)) });
  const cases: [string, WindowReading[], PacerInput['recentRuns']][] = [
    ['five-hour: five runs between the reading and its reset', [fiveHour], ranBefore(5, 3)],
    ['weekly: a hundred runs between the reading and its reset', [week], ranBefore(100, 48)],
  ];
  for (const [label, readings, recentRuns] of cases) {
    assert.deepEqual(decide(input(DAYTIME, { readings, recentRuns })), { allow: true, band: 'daytime' }, label);
  }
});

test('concurrency: the overall ceiling holds in daytime, morning and overnight alike', () => {
  assert.deepEqual(decide(input(DAYTIME, { activeRuns: 3 })), {
    allow: false,
    band: 'daytime',
    reason: 'concurrency',
    retryAt: undefined,
  });
  assert.equal(decide(input(MORNING, { activeRuns: 3 })).allow, false);
  assert.equal(decide(input(OVERNIGHT, { activeRuns: 3 })).allow, false);
});

test('p0 bypasses reserve not pause', () => {
  const full = [
    reading('five_hour', 0.85, DAYTIME),
    reading('seven_day', 0.97, DAYTIME, {
      status: 'allowed_warning',
      resetsAt: nowSeconds(DAYTIME) + HOUR_S,
    }),
  ];
  assert.deepEqual(decide(input(DAYTIME, { readings: full, activeRuns: 1, priority: 0 })), { allow: true, band: 'daytime' });
  const stale = [reading('five_hour', 0.1, new Date(DAYTIME.getTime() - 16 * MINUTE_MS))];
  assert.deepEqual(decide(input(DAYTIME, { readings: stale, activeRuns: 1, priority: 0 })), {
    allow: false,
    band: 'daytime',
    reason: 'stale_usage',
    retryAt: undefined,
  });
  assert.equal(decide(input(DAYTIME, { readings: [], recentPause: true, priority: 0 })).allow, false);
  assert.equal(decide(input(DAYTIME, { readings: stale, priority: 0 })).allow, true);
  const pausedUntil = nowSeconds(DAYTIME) + HOUR_S;
  assert.deepEqual(decide(input(DAYTIME, { pausedUntil, priority: 0 })), {
    allow: false,
    band: 'daytime',
    reason: 'usage_paused',
    retryAt: pausedUntil,
  });
  const rejectedAt = nowSeconds(DAYTIME) + 600;
  const rejected = [
    reading('five_hour', 1, DAYTIME, {
      status: 'rejected',
      resetsAt: rejectedAt,
    }),
  ];
  assert.deepEqual(decide(input(DAYTIME, { readings: rejected, priority: 0 })), {
    allow: false,
    band: 'daytime',
    reason: 'usage_paused',
    retryAt: rejectedAt + 120,
  });
});

test('pause persists across reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-pacer-'));
  try {
    const path = join(dir, 'bullpen.db');
    const resetsAt = nowSeconds(OVERNIGHT) + 600;
    const first = openDatabase(path);
    pacerAt(first, OVERNIGHT).observe([reading('five_hour', 1, OVERNIGHT, { status: 'rejected', resetsAt })]);
    first.close();

    const db = openDatabase(path);
    const paused = { allow: false, band: 'overnight', reason: 'usage_paused', retryAt: resetsAt + 120 };
    const during = new Date(OVERNIGHT.getTime() + MINUTE_MS);
    assert.deepEqual(await pacerAt(db, during).admit({ priority: 2, activeRuns: 0 }), paused);
    assert.deepEqual(await pacerAt(db, during).admit({ priority: 0, activeRuns: 0 }), paused);
    assert.deepEqual(await pacerAt(db, new Date((resetsAt + 119) * 1000)).admit({ priority: 2, activeRuns: 0 }), paused);
    assert.equal(listEvents(db, 0, 100).filter((e) => e.kind === 'usage_resume').length, 0);

    const after = new Date((resetsAt + 121) * 1000);
    assert.deepEqual(await pacerAt(db, after).admit({ priority: 2, activeRuns: 0 }), { allow: true, band: 'overnight' });
    assert.equal(listEvents(db, 0, 100).filter((e) => e.kind === 'usage_resume').length, 1);
    assert.equal(db.prepare('SELECT paused_until FROM pacer_state WHERE id = 1').get()?.['paused_until'] ?? null, null);
    await pacerAt(db, after).admit({ priority: 2, activeRuns: 0 });
    assert.equal(listEvents(db, 0, 100).filter((e) => e.kind === 'usage_resume').length, 1);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing resetsAt → 30 min pause', async () => {
  const db = openDatabase(':memory:');
  const pacer = pacerAt(db, OVERNIGHT);
  pacer.onLimitHit(undefined);
  const retryAt = nowSeconds(OVERNIGHT) + 30 * 60;
  assert.deepEqual(await pacer.admit({ priority: 0, activeRuns: 0 }), { allow: false, band: 'overnight', reason: 'usage_paused', retryAt });
  const later = new Date(OVERNIGHT.getTime() + 10 * MINUTE_MS);
  pacerAt(db, later).observe([reading('five_hour', 1, later, { status: 'rejected' })]);
  assert.equal(pacerAt(db, later).status().pausedUntil, nowSeconds(later) + 30 * 60);
  pacerAt(db, OVERNIGHT).onLimitHit(nowSeconds(OVERNIGHT));
  assert.equal(pacerAt(db, later).status().pausedUntil, nowSeconds(later) + 30 * 60);
  assert.equal(listEvents(db, 0, 100).filter((e) => e.kind === 'usage_pause').length, 2);
});

test('a rejected reading without resetsAt expires 30 min after it was observed', async () => {
  const rejected = reading('five_hour', 1, OVERNIGHT, { status: 'rejected' });
  const end = nowSeconds(OVERNIGHT) + 30 * 60;
  const at29 = new Date(OVERNIGHT.getTime() + 29 * MINUTE_MS);
  const at31 = new Date(OVERNIGHT.getTime() + 31 * MINUTE_MS);
  assert.deepEqual(decide(input(at29, { readings: [rejected] })), { allow: false, band: 'overnight', reason: 'usage_paused', retryAt: end });
  assert.deepEqual(decide(input(at31, { readings: [rejected] })), { allow: true, band: 'overnight' });

  const db = openDatabase(':memory:');
  pacerAt(db, OVERNIGHT).observe([rejected]);
  assert.deepEqual(await pacerAt(db, at29).admit({ priority: 2, activeRuns: 0 }), { allow: false, band: 'overnight', reason: 'usage_paused', retryAt: end });
  assert.deepEqual(await pacerAt(db, at31).admit({ priority: 2, activeRuns: 0 }), { allow: true, band: 'overnight' });
  assert.equal(listEvents(db, 0, 100).filter((e) => e.kind === 'usage_resume').length, 1);
});

test('sprint and daytime both allow the configured three runs; a fourth refuses', () => {
  const sprintDay = new Date('2026-12-09T17:00:00Z');
  const normalDay = new Date('2026-12-21T17:00:00Z');
  const quiet = [reading('five_hour', 0.1, sprintDay)];
  assert.equal(decide(input(sprintDay, { readings: quiet, activeRuns: 2 })).allow, true);
  assert.deepEqual(decide(input(sprintDay, { readings: quiet, activeRuns: 3 })), { allow: false, band: 'daytime', reason: 'concurrency', retryAt: undefined });
  const normalQuiet = [reading('five_hour', 0.1, normalDay)];
  assert.deepEqual(decide(input(normalDay, { readings: normalQuiet, activeRuns: 3 })), { allow: false, band: 'daytime', reason: 'concurrency', retryAt: undefined });
});

test('BULLPEN-298: configured run ceilings replace the defaults, daytime and sprint separately', () => {
  const limits = { daytime: 2, sprint: 3 };
  const sprintDay = new Date('2026-12-09T17:00:00Z');
  const normalDay = new Date('2026-12-21T17:00:00Z');
  const quiet = (at: Date) => [reading('five_hour', 0.1, at)];
  assert.equal(decide(input(normalDay, { readings: quiet(normalDay), activeRuns: 1, limits })).allow, true);
  assert.deepEqual(decide(input(normalDay, { readings: quiet(normalDay), activeRuns: 2, limits })), { allow: false, band: 'daytime', reason: 'concurrency', retryAt: undefined });
  assert.equal(decide(input(sprintDay, { readings: quiet(sprintDay), activeRuns: 2, limits })).allow, true);
  assert.deepEqual(decide(input(sprintDay, { readings: quiet(sprintDay), activeRuns: 3, limits })), { allow: false, band: 'daytime', reason: 'concurrency', retryAt: undefined });
});

test('BULLPEN-81 sprint (Dec 8–11): five-hour windows run to the hard ceiling and weekly pace drops its reserve', () => {
  const sprintDay = new Date('2026-12-09T17:00:00Z');
  const normalDay = new Date('2026-12-21T17:00:00Z');
  assert.equal(decide(input(sprintDay, { readings: [reading('five_hour', 0.8, sprintDay)], predictedCost: 0.1 })).allow, true);
  assert.equal(decide(input(normalDay, { readings: [reading('five_hour', 0.8, normalDay)], predictedCost: 0.1 })).allow, false);
  const weekly = (at: Date): WindowReading[] => [reading('five_hour', 0.1, at), reading('seven_day', 0.9, at, { resetsAt: nowSeconds(at) + 3 * 24 * HOUR_S })];
  assert.equal(decide(input(sprintDay, { readings: weekly(sprintDay), predictedCost: 0.01 })).allow, true);
  assert.equal(decide(input(normalDay, { readings: weekly(normalDay), predictedCost: 0.01 })).allow, false);
});

test('BULLPEN-81 sprint: the five-hour ceiling is 98% at any hour, and a five-hour warning blocks only outside it', () => {
  const sprintMorning = new Date('2026-12-09T12:30:00Z');
  const normalMorning = new Date('2026-12-21T12:30:00Z');
  const warned = (at: Date): WindowReading[] => [reading('five_hour', 0.5, at, { status: 'allowed_warning', resetsAt: nowSeconds(at) + HOUR_S })];
  const cases: [string, PacerInput, string | true][] = [
    ['sprint morning at 85% + 10% is under 98%', input(sprintMorning, { readings: [reading('five_hour', 0.85, sprintMorning)] }), true],
    ['sprint morning at 89% + 10% passes 98%', input(sprintMorning, { readings: [reading('five_hour', 0.89, sprintMorning)] }), 'daytime_reserve'],
    ['a sprint five-hour warning does not block', input(sprintMorning, { readings: warned(sprintMorning) }), true],
    ['outside a sprint a five-hour warning blocks', input(normalMorning, { readings: warned(normalMorning) }), 'usage_warning'],
  ];
  for (const [name, asked, expected] of cases) {
    const decision = decide(asked);
    assert.equal(decision.allow ? true : decision.reason, expected, name);
  }
});

test('Kevin 22 Dec: outside a sprint the 50/70/90 five-hour ceilings stand, and the BULLPEN-305 run ceiling near a weekly reset survives them', () => {
  const normalDay = new Date('2026-12-21T17:00:00Z');
  const fiveHour = (at: Date, utilization: number): WindowReading => reading('five_hour', utilization, at);
  const cases: [string, Date, number, string | true][] = [
    ['daytime 40% + 10% is at the 50% ceiling', DAYTIME, 0.4, true],
    ['daytime 41% + 10% passes it', DAYTIME, 0.41, 'daytime_reserve'],
    ['morning 61% + 10% passes 70%', MORNING, 0.61, 'daytime_reserve'],
    ['overnight 81% + 10% passes 90%', OVERNIGHT, 0.81, 'daytime_reserve'],
    ['overnight 80% + 10% is at 90%', OVERNIGHT, 0.8, true],
  ];
  for (const [name, at, utilization, expected] of cases) {
    const decision = decide(input(at, { readings: [fiveHour(at, utilization)] }));
    assert.equal(decision.allow ? true : decision.reason, expected, name);
  }
  const nearReset = [fiveHour(normalDay, 0.3), reading('seven_day', 0.58, normalDay, { resetsAt: nowSeconds(normalDay) + 3 * HOUR_S })];
  const oneRunDay = { daytime: 1, sprint: 5 };
  assert.equal(decide(input(normalDay, { readings: nearReset, activeRuns: 4, limits: oneRunDay })).allow, true, 'BULLPEN-305: five runs at once under the daytime ceiling');
  assert.equal(decide(input(normalDay, { readings: nearReset, activeRuns: 5, limits: oneRunDay })).allow, false, 'BULLPEN-305: the run ceiling is five');
});

test('Kevin 22 Dec: a release with under 3% of the five-hour block left, or too little for its predicted cost, waits for the reset (release_waits_for_reset)', () => {
  const sprintDay = new Date('2026-12-09T17:00:00Z');
  const resetsAt = nowSeconds(sprintDay) + HOUR_S;
  const release = (utilization: number, predictedCost: number): PacerInput =>
    input(sprintDay, { priority: 1, skipWeeklyPace: true, skipConcurrency: true, predictedCost, readings: [reading('five_hour', utilization, sprintDay, { resetsAt })] });
  const waits = { allow: false, band: 'daytime', reason: 'release_waits_for_reset', retryAt: resetsAt };
  const cases: [string, number, number][] = [
    ['under 3% left', 0.975, 0.01],
    ['5% left but the predicted cost would pass the 98% ceiling', 0.95, 0.1],
  ];
  for (const [name, utilization, predictedCost] of cases) {
    assert.deepEqual(decide(release(utilization, predictedCost)), waits, name);
    const run = decide({ ...release(utilization, predictedCost), skipWeeklyPace: false, skipConcurrency: false });
    assert.equal(run.allow ? '' : run.reason, 'daytime_reserve', `an ordinary run keeps its own reason: ${name}`);
  }
  assert.equal(decide(release(0.96, 0.01)).allow, true, 'with 4% left the release starts');
});

test('BULLPEN-295: an allowed reading for the window that paused dispatch lifts the pause (manual reset)', () => {
  const db = openDatabase(':memory:');
  const resetsAt = nowSeconds(OVERNIGHT) + 6 * HOUR_S;
  pacerAt(db, OVERNIGHT).observe([reading('five_hour', 1, OVERNIGHT, { status: 'rejected', resetsAt })]);
  const later = new Date(OVERNIGHT.getTime() + MINUTE_MS);
  pacerAt(db, later).observe([reading('five_hour', 0, later)]);
  assert.deepEqual(decide(input(later, { readings: [reading('five_hour', 0, later)], pausedUntil: pacerPause(db) })), { allow: true, band: 'overnight' });
  assert.equal(listEvents(db, 0, 100).filter((e) => e.kind === 'usage_resume').length, 1);
});

test('BULLPEN-295: a still-rejected reading does not lift the pause', () => {
  const db = openDatabase(':memory:');
  const resetsAt = nowSeconds(OVERNIGHT) + 6 * HOUR_S;
  pacerAt(db, OVERNIGHT).observe([reading('five_hour', 1, OVERNIGHT, { status: 'rejected', resetsAt })]);
  const later = new Date(OVERNIGHT.getTime() + MINUTE_MS);
  pacerAt(db, later).observe([reading('five_hour', 1, later, { status: 'rejected', resetsAt })]);
  assert.equal(pacerPause(db), resetsAt + 120);
});

test('BULLPEN-295: an allowed reading for another window does not lift a five-hour pause', () => {
  const db = openDatabase(':memory:');
  const resetsAt = nowSeconds(OVERNIGHT) + 6 * HOUR_S;
  pacerAt(db, OVERNIGHT).observe([reading('five_hour', 1, OVERNIGHT, { status: 'rejected', resetsAt })]);
  pacerAt(db, OVERNIGHT).observe([reading('seven_day', 0.3, OVERNIGHT)]);
  assert.equal(pacerPause(db), resetsAt + 120);
});

test('BULLPEN-295: a limit_hit pause is not lifted by an allowed reading', () => {
  const db = openDatabase(':memory:');
  const resetsAt = nowSeconds(OVERNIGHT) + 6 * HOUR_S;
  const pacer = pacerAt(db, OVERNIGHT);
  pacer.onLimitHit(resetsAt);
  pacer.observe([reading('five_hour', 0, OVERNIGHT)]);
  assert.equal(pacerPause(db), resetsAt + 120);
});

function pacerPause(db: DatabaseSync): number | undefined {
  const row = db.prepare('SELECT paused_until FROM pacer_state WHERE id = 1').get();
  return row === undefined || row['paused_until'] === null ? undefined : Number(row['paused_until']);
}

test('repeated rejected readings set the pause once', () => {
  const db = openDatabase(':memory:');
  const resetsAt = nowSeconds(OVERNIGHT) + 600;
  const pacer = pacerAt(db, OVERNIGHT);
  for (let line = 0; line < 3; line += 1) pacer.observe([reading('five_hour', 1, OVERNIGHT, { status: 'rejected', resetsAt })]);
  pacer.onLimitHit(resetsAt);
  assert.equal(listEvents(db, 0, 100).filter((e) => e.kind === 'usage_pause').length, 1);
});

function probingPacer(db: DatabaseSync, clock: () => Date, probe: () => Promise<WindowReading[] | undefined>, limits?: RunLimits): Pacer {
  return new Pacer({ db, redactor: new Redactor(), tz: TZ, now: clock, probe, limits });
}

test('BULLPEN-157: a burst of starts on a stale reading makes one refresh, then the normal decision runs on its value', async () => {
  const db = openDatabase(':memory:');
  let probes = 0;
  let clock = DAYTIME;
  let utilization = 0.1;
  const pacer = probingPacer(db, () => clock, async () => {
    probes += 1;
    return [reading('five_hour', utilization, clock, { source: 'probe' })];
  }, CONFIG_DEFAULT_LIMITS);
  const burst = await Promise.all([0, 0, 0].map(async () => pacer.admit({ priority: 0, activeRuns: 1 })));
  assert.deepEqual(burst, [0, 0, 0].map(() => ({ allow: true, band: 'daytime' })));
  assert.equal(probes, 1);
  clock = new Date(DAYTIME.getTime() + 20 * MINUTE_MS);
  utilization = 0.45;
  assert.deepEqual(await pacer.admit({ priority: 2, activeRuns: 0 }), { allow: false, band: 'daytime', reason: 'daytime_reserve', retryAt: undefined });
  assert.equal(probes, 2);
  clock = new Date(DAYTIME.getTime() + 22 * MINUTE_MS);
  await pacer.admit({ priority: 2, activeRuns: 0 });
  assert.equal(probes, 2);
});

test('BULLPEN-157: a failed refresh refuses as stale_usage, says so, retries in 5 min, and is not repeated sooner', async () => {
  const db = openDatabase(':memory:');
  let probes = 0;
  let clock = DAYTIME;
  const pacer = probingPacer(db, () => clock, async () => {
    probes += 1;
    if (probes > 1) throw new Error('probe exploded');
    return undefined;
  });
  for (const [minute, probesAfter, retryMinute] of [[0, 1, 5], [4, 1, 5], [6, 2, 11]] as const) {
    clock = new Date(DAYTIME.getTime() + minute * MINUTE_MS);
    const retryAt = nowSeconds(DAYTIME) + retryMinute * 60;
    assert.deepEqual(await pacer.admit({ priority: 2, activeRuns: 1 }), { allow: false, band: 'daytime', reason: 'stale_usage', retryAt, usageRefresh: 'failed' }, `minute ${minute}`);
    assert.equal(probes, probesAfter, `minute ${minute}`);
  }
  assert.equal(listEvents(db, 0, 100).find((e) => e.kind === 'error')?.payload['stage'], 'usage_probe');
  const off = new Pacer({ db: openDatabase(':memory:'), redactor: new Redactor(), tz: TZ, now: () => DAYTIME, probe: Object.assign(async () => undefined, { available: () => false }) });
  assert.deepEqual(await off.admit({ priority: 2, activeRuns: 1 }), { allow: false, band: 'daytime', reason: 'stale_usage', retryAt: undefined, usageRefresh: 'unavailable' });
});

test('BULLPEN-259: outage, recovery and reset: status says normal, degraded or exhausted and dispatch follows the recorded runs', async () => {
  const db = openDatabase(':memory:');
  let clock = DAYTIME;
  let fresh: number | undefined;
  const read = async () => (fresh === undefined ? undefined : [reading('five_hour', fresh, clock, { source: 'probe', resetsAt: nowSeconds(clock) + HOUR_S })]);
  const pacer = probingPacer(db, () => clock, Object.assign(read, { lastMiss: () => (fresh === undefined ? 'usage response has no rate_limits' : undefined) }));
  const minutesAgo = (minutes: number) => new Date(clock.getTime() - minutes * MINUTE_MS).toISOString();
  const insert = db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at) VALUES (?, 'p', 't', 0, 'done', ?, ?)");
  const run = { run: (id: string, startedAt: string) => insert.run(id, startedAt, new Date(Date.parse(startedAt) + MINUTE_MS).toISOString()) };
  for (const [id, minutes] of [['a', 30], ['b', 60], ['c', 90], ['d', 120], ['old', 400]] as const) run.run(id, minutesAgo(minutes));
  assert.deepEqual(await pacer.admit({ priority: 2, activeRuns: 0 }), { allow: true, band: 'daytime' });
  assert.equal(pacer.status().telemetry.state, 'degraded');
  assert.match(pacer.status().telemetry.detail, /Probe: usage response has no rate_limits/);
  run.run('e', minutesAgo(10));
  assert.deepEqual(await pacer.admit({ priority: 2, activeRuns: 0 }), { allow: false, band: 'daytime', reason: 'daytime_reserve', retryAt: undefined });
  for (const id of ['f', 'g', 'h', 'i']) run.run(id, minutesAgo(5));
  assert.equal(pacer.status().telemetry.state, 'exhausted');
  assert.equal((await pacer.admit({ priority: 0, activeRuns: 0 })).allow, false);
  fresh = 0.2;
  clock = new Date(DAYTIME.getTime() + 6 * MINUTE_MS);
  assert.deepEqual(await pacer.admit({ priority: 2, activeRuns: 0 }), { allow: true, band: 'daytime' });
  assert.deepEqual(pacer.status().telemetry, { state: 'normal', detail: 'Usage readings are fresh.', lastReadingAt: clock.toISOString() });
  pacer.observe([reading('five_hour', 1, clock, { status: 'rejected', resetsAt: nowSeconds(clock) + 600 })]);
  assert.equal(pacer.status().telemetry.state, 'exhausted');
  assert.equal((await pacer.admit({ priority: 0, activeRuns: 0 })).allow, false);
  clock = new Date(clock.getTime() + 13 * MINUTE_MS);
  assert.deepEqual(await pacer.admit({ priority: 2, activeRuns: 0 }), { allow: true, band: 'daytime' });
  assert.equal(pacer.status().telemetry.state, 'normal');
});

test('predicted run cost is the median of the last 10 non-null deltas, default 0.10', () => {
  const db = openDatabase(':memory:');
  assert.equal(predictedRunCost(db), 0.1);
  const insert = db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, usage_delta) VALUES (?, 'p', 't', 0, 'done', ?, ?)");
  insert.run('old', '2026-11-01T00:00:00Z', 0.9);
  for (let i = 0; i < 10; i += 1) insert.run(`r${i}`, `2026-11-02T00:00:${String(i).padStart(2, '0')}Z`, i < 5 ? 0.0625 : 0.25);
  insert.run('null', '2026-11-03T00:00:00Z', null);
  assert.equal(predictedRunCost(db), (0.0625 + 0.25) / 2);
  insert.run('newest', '2026-11-04T00:00:00Z', 0.25);
  assert.equal(predictedRunCost(db), 0.25);
});

test('BULLPEN-313: runs that recorded no (or almost no) usage gain cannot make a run look free to the pacer', async () => {
  for (const [fiveHour, delta] of [[0.5, 0], [0.45, 0.001]] as const) {
    const db = openDatabase(':memory:');
    for (let i = 0; i < 10; i += 1) db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, usage_delta) VALUES (?, 'p', 't', 0, 'done', '2026-11-02T00:00:00Z', ?)").run(`z${i}`, delta);
    const pacer = pacerAt(db, DAYTIME);
    pacer.observe([reading('five_hour', fiveHour, DAYTIME)]);
    assert.deepEqual(await pacer.admit({ priority: 2, activeRuns: 0 }), { allow: false, band: 'daytime', reason: 'daytime_reserve', retryAt: undefined }, `${fiveHour} with deltas ${delta}`);
  }
});

test('BULLPEN-313 / BULLPEN-355: a delta below 0.01 is costed as a default run; a real small delta counts as recorded', () => {
  for (const [delta, expected] of [[0, 0.1], [0.005, 0.1], [0.03, 0.03], [0.2, 0.2]] as const) {
    const db = openDatabase(':memory:');
    const insert = db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, usage_delta) VALUES (?, 'p', 't', 0, 'done', ?, ?)");
    for (let i = 0; i < 10; i += 1) insert.run(`r${i}`, `2026-11-02T00:00:${String(i).padStart(2, '0')}Z`, delta);
    assert.equal(predictedRunCost(db), expected, `ten runs at delta ${delta}`);
  }
});

test('status reports band, windows, pause and the last decision', async () => {
  const db = openDatabase(':memory:');
  const pacer = pacerAt(db, DAYTIME);
  pacer.observe([reading('five_hour', 0.45, DAYTIME)]);
  assert.equal(pacer.status().lastDecision, undefined);
  await pacer.admit({ priority: 2, activeRuns: 0 });
  const status = pacer.status();
  assert.equal(status.band, 'daytime');
  assert.deepEqual(
    status.windows.map((w) => [w.window, w.utilization]),
    [['five_hour', 0.45]],
  );
  assert.equal(status.pausedUntil, undefined);
  assert.deepEqual(status.lastDecision, { allow: false, band: 'daytime', reason: 'daytime_reserve', retryAt: undefined });
});

function week(utilization: number, hoursLeft: number, extra: Partial<WindowReading> = {}, fiveHour = 0.02): WindowReading[] {
  const resetsAt = nowSeconds(DAYTIME) + hoursLeft * HOUR_S;
  return [reading('five_hour', fiveHour, DAYTIME), reading('seven_day', utilization, DAYTIME, { resetsAt, ...extra })];
}

function verdictFor(readings: WindowReading[], overrides: Partial<PacerInput> = {}): boolean {
  return decide(input(DAYTIME, { readings, predictedCost: 0.02, ...overrides })).allow;
}

test('76% used with 17 h left allows dispatch, warning or not', () => {
  assert.equal(verdictFor(week(0.76, 17)), true);
  assert.equal(verdictFor(week(0.77, 15, { status: 'allowed_warning' })), true);
});

test('a fast burn early in the week throttles, P1 outlasts P2, P0 passes', () => {
  assert.equal(verdictFor(week(0.5, 120)), false);
  assert.equal(verdictFor(week(0.2, 144)), true);
  assert.equal(verdictFor(week(0.6, 120), { priority: 1 }), true);
  assert.equal(verdictFor(week(0.6, 120), { priority: 2 }), false);
  assert.equal(verdictFor(week(0.8, 120), { priority: 1 }), false);
  assert.equal(verdictFor(week(0.8, 120), { priority: 0 }), true);
});

test('a pace refusal says when the pace line catches up', () => {
  const decision = decide(input(DAYTIME, { readings: week(0.5, 120), predictedCost: 0 }));
  assert.equal(decision.allow === false && decision.reason, 'weekly_reserve');
  assert.equal(decision.allow === false && decision.retryAt, nowSeconds(DAYTIME) + 4.8 * HOUR_S);
});

test('BULLPEN-81: the sprint drops the weekly reserve between its dates only, up to 98%', () => {
  const weekReset = nowSeconds(new Date('2026-12-15T06:00:00Z'));
  const cases: [string, number, boolean][] = [
    ['2026-12-08T05:59:59Z', 0.6, false],
    ['2026-12-08T06:00:00Z', 0.6, true],
    ['2026-12-09T17:00:00Z', 0.6, true],
    ['2026-12-09T17:00:00Z', 0.98, false],
    ['2026-12-11T04:59:59Z', 0.6, true],
    ['2026-12-11T05:00:00Z', 0.6, false],
  ];
  for (const [at, used, allowed] of cases) {
    const now = new Date(at);
    const readings = [reading('five_hour', 0.1, now), reading('seven_day', used, now, { resetsAt: weekReset })];
    assert.equal(decide(input(now, { readings, predictedCost: 0.02 })).allow, allowed, `${at} at ${used}`);
    assert.equal(weeklyPaceLine(readings, now)?.includes('Sprint mode is on'), at >= '2026-12-08T06' && at < '2026-12-11T05', at);
  }
});

test('near 100% always stops, P0 and override included', () => {
  for (const readings of [week(0.99, 1), week(0.1, 100, {}, 0.99)]) {
    assert.equal(verdictFor(readings, { priority: 0 }), false);
    assert.equal(verdictFor(readings, { override: true }), false);
  }
});

test('the five-hour window still applies with a healthy week', () => {
  assert.equal(verdictFor(week(0.2, 17, {}, 0.6)), false);
});

test('override passes pace, warning and five-hour reserve, not concurrency or a pause', () => {
  const readings = week(0.9, 120, { status: 'allowed_warning' }, 0.6);
  assert.equal(verdictFor(readings), false);
  assert.equal(verdictFor(readings, { override: true }), true);
  assert.equal(verdictFor(readings, { override: true, activeRuns: 3 }), false);
  assert.equal(verdictFor(readings, { override: true, pausedUntil: nowSeconds(DAYTIME) + HOUR_S }), false);
});

test('BULLPEN-146: a five-hour target lifts the daytime ceiling, never passes the hard ceiling, and ends on its own', async () => {
  const db = openDatabase(':memory:');
  const probeAt = (now: Date): Pacer => pacerAt(db, now);
  const start = DAYTIME;
  probeAt(start).observe([reading('five_hour', 0.61, start)]);
  const ask = { priority: 2, activeRuns: 0 };
  assert.equal((await probeAt(start).admit(ask)).allow, false, 'no target: daytime reserve');
  probeAt(start).setFiveHourTarget(0.9, nowSeconds(start) + 3600);
  assert.equal((await probeAt(start).admit(ask)).allow, true, 'target active');
  assert.equal(probeAt(start).status().fiveHourTarget?.target, 0.9);
  const later = new Date(start.getTime() + 2 * 3600_000);
  probeAt(later).observe([reading('five_hour', 0.61, later)]);
  assert.equal((await probeAt(later).admit(ask)).allow, false, 'target ended: normal pacing');
  assert.equal(probeAt(later).status().fiveHourTarget, undefined);
  probeAt(start).setFiveHourTarget(0.98, nowSeconds(start) + 3600);
  probeAt(start).observe([reading('five_hour', 0.97, start)]);
  assert.equal((await probeAt(start).admit(ask)).allow, false, 'hard ceiling still refuses');
});

test('BULLPEN-166: skipWeeklyPace lifts only the weekly pace; the hard ceiling and a pause still refuse', () => {
  const week = (utilization: number): WindowReading => reading('seven_day', utilization, DAYTIME, { resetsAt: nowSeconds(DAYTIME) + 3 * 24 * HOUR_S });
  const base = (readings: WindowReading[], extra: Partial<PacerInput> = {}): PacerInput =>
    input(DAYTIME, { priority: 1, readings: [reading('five_hour', 0.1, DAYTIME), ...readings], ...extra });
  const overPace = base([week(0.83)]);
  assert.equal(decide(overPace).allow, false, 'without the exemption the weekly pace refuses');
  assert.equal(decide({ ...overPace, skipWeeklyPace: true }).allow, true);
  assert.equal(decide({ ...base([week(0.99)]), skipWeeklyPace: true }).allow, false, 'the hard ceiling still holds');
  assert.equal(decide({ ...overPace, skipWeeklyPace: true, pausedUntil: nowSeconds(DAYTIME) + HOUR_S }).allow, false, 'a pause still holds');
});

test('BULLPEN-168: skipConcurrency lifts only the daytime run limit (three by default); a pause still refuses', () => {
  const busy = input(DAYTIME, { priority: 1, activeRuns: 3 });
  assert.equal(decide(busy).allow, false, 'without the exemption a running build refuses');
  assert.equal(decide({ ...busy, skipConcurrency: true }).allow, true);
  assert.equal(decide({ ...busy, skipConcurrency: true, pausedUntil: nowSeconds(DAYTIME) + HOUR_S }).allow, false);
});

test('BULLPEN-295: a reset of the window that paused dispatch keeps the pause while another window is still rejected', () => {
  const db = openDatabase(':memory:');
  const fiveHourEnd = nowSeconds(OVERNIGHT) + 6 * HOUR_S;
  const weeklyEnd = nowSeconds(OVERNIGHT) + HOUR_S;
  pacerAt(db, OVERNIGHT).observe([reading('five_hour', 1, OVERNIGHT, { status: 'rejected', resetsAt: fiveHourEnd })]);
  pacerAt(db, OVERNIGHT).observe([reading('seven_day', 1, OVERNIGHT, { status: 'rejected', resetsAt: weeklyEnd })]);
  const later = new Date(OVERNIGHT.getTime() + MINUTE_MS);
  pacerAt(db, later).observe([reading('five_hour', 0, later)]);
  assert.equal(pacerPause(db), fiveHourEnd + 120);
});

test('BULLPEN-305: outside a sprint the ceiling rises as the weekly reset nears and unspent usage grows', () => {
  const now = new Date('2026-12-21T17:00:00Z');
  const resetIn = (hours: number) => nowSeconds(now) + hours * 3600;
  const week = (utilization: number, hours: number) => [reading('seven_day', utilization, now, { resetsAt: resetIn(hours) })];
  const cases: [string, WindowReading[], number][] = [
    ['3h before the reset with 40% unused rises to the cap', week(0.58, 3), 5],
    ['5 days before the reset with 40% unused stays at one run', week(0.58, 120), 1],
    ['3h before the reset with almost nothing unused stays at one run', week(0.97, 3), 1],
    ['no weekly reading keeps the daytime limit', [], 1],
  ];
  for (const [name, readings, expected] of cases) {
    assert.equal(deadlineRunLimit({ daytime: 1, cap: 5, predictedCost: 0.1, now, readings }), expected, name);
  }
});

test('BULLPEN-305: mid-sprint at 90% used keeps the full sprint ceiling', () => {
  const limits = { daytime: 1, sprint: 5 };
  const sprintDay = new Date('2026-12-09T17:00:00Z');
  const resetsAt = nowSeconds(sprintDay) + 2 * 24 * 3600;
  const readings = [reading('five_hour', 0.1, sprintDay), reading('seven_day', 0.9, sprintDay, { resetsAt })];
  assert.equal(decide(input(sprintDay, { readings, activeRuns: 4, limits })).allow, true);
  assert.equal(decide(input(sprintDay, { readings, activeRuns: 5, limits })).allow, false);
});

test('BULLPEN-305 with BULLPEN-259: overnight with no fresh reading is held to the degraded limit; with fresh usage the overall ceiling holds', () => {
  const sprintNight = new Date('2026-12-09T06:30:00Z');
  const staleNight = [reading('five_hour', 0.1, new Date('2026-12-09T00:00:00Z'))];
  assert.equal(decide(input(sprintNight, { readings: staleNight, activeRuns: 1, skipWeeklyPace: true })).allow, true);
  assert.deepEqual(decide(input(sprintNight, { readings: staleNight, activeRuns: 2, skipWeeklyPace: true })), { allow: false, band: 'overnight', reason: 'stale_usage', retryAt: undefined });
  const freshNight = [reading('five_hour', 0.1, sprintNight)];
  assert.equal(decide(input(sprintNight, { readings: freshNight, activeRuns: 2, skipWeeklyPace: true })).allow, true);
  assert.deepEqual(decide(input(sprintNight, { readings: freshNight, activeRuns: 3, skipWeeklyPace: true })), { allow: false, band: 'overnight', reason: 'concurrency', retryAt: undefined });
});

test('BULLPEN-305 (review): a zero or near-zero predicted run cost is costed as a default run, so it does not lift the deadline ceiling', () => {
  const now = new Date('2026-12-17T16:00:00Z');
  const weekly = [reading('seven_day', 0.5, now, { resetsAt: nowSeconds(now) + 5 * 24 * HOUR_S })];
  const ceiling = (predictedCost: number): number => deadlineRunLimit({ daytime: 1, cap: 5, predictedCost, now, readings: weekly });
  const normal = ceiling(0.1);
  for (const cost of [0, 1e-12, 0.001]) {
    assert.equal(ceiling(cost), normal, `cost ${cost}: the same as a default run`);
  }
  assert.notEqual(ceiling(0.03), normal, 'BULLPEN-355: a real 0.03 cost is not lifted to the default 0.10 in the deadline ceiling');
});

test('BULLPEN-295 (review): a reading observed before the pause was set does not lift it', () => {
  const db = openDatabase(':memory:');
  const resetsAt = nowSeconds(OVERNIGHT) + 6 * HOUR_S;
  pacerAt(db, OVERNIGHT).observe([reading('five_hour', 1, OVERNIGHT, { status: 'rejected', resetsAt })]);
  const stale = new Date(OVERNIGHT.getTime() - MINUTE_MS);
  pacerAt(db, OVERNIGHT).observe([reading('five_hour', 0, stale)]);
  assert.notEqual(pacerAt(db, OVERNIGHT).status().pausedUntil, undefined, 'a pre-pause reading keeps the pause');
  assert.equal(listEvents(db, 0, 100).filter((e) => e.kind === 'usage_resume').length, 0);
});

test('overall ceiling: three runs across all repos refuse a fourth start at any hour, P0 and fresh overnight usage included', () => {
  const limits = CONFIG_DEFAULT_LIMITS;
  const refused = (band: PacerDecision['band']): PacerDecision => ({ allow: false, band, reason: 'concurrency', retryAt: undefined });
  const cases: [string, Date, number, number, PacerDecision][] = [
    ['overnight, fresh usage, P2, three running', OVERNIGHT, 2, 3, refused('overnight')],
    ['overnight, fresh usage, P0, three running', OVERNIGHT, 0, 3, refused('overnight')],
    ['daytime, P0, three running', DAYTIME, 0, 3, refused('daytime')],
    ['morning, P0, three running', MORNING, 0, 3, refused('morning')],
    ['overnight, fresh usage, P2, two running', OVERNIGHT, 2, 2, { allow: true, band: 'overnight' }],
    ['daytime, P0, two running', DAYTIME, 0, 2, { allow: true, band: 'daytime' }],
  ];
  for (const [name, now, priority, activeRuns, expected] of cases) {
    assert.deepEqual(decide(input(now, { priority, activeRuns, limits })), expected, name);
    assert.deepEqual(decideOffSubscription({ now, tz: TZ, activeRuns, priority, limits }), expected, `${name} (off subscription)`);
  }
});

test('usage pacing: a reading with no reset time still counts against the hard ceiling 31 minutes after it was taken', () => {
  const taken = new Date(DAYTIME.getTime() - 31 * MINUTE_MS);
  const cases: [string, WindowReading[], number][] = [
    ['weekly at 97.5%, P1', [reading('five_hour', 0.1, taken), reading('seven_day', 0.975, taken)], 1],
    ['five-hour at 97%, P0', [reading('five_hour', 0.97, taken)], 0],
  ];
  for (const [label, readings, priority] of cases) {
    const verdict = decide(input(DAYTIME, { readings, priority }));
    assert.equal(verdict.allow, false, label);
  }
});

test('usage pacing: a usage pause lifted by a fresh allowed reading no longer counts as recent once usage goes stale', async () => {
  const db = openDatabase(':memory:');
  let clock = DAYTIME;
  const pacer = new Pacer({ db, redactor: new Redactor(), tz: TZ, now: () => clock, probe: undefined });
  const resetsAt = nowSeconds(DAYTIME) + 3 * HOUR_S;
  pacer.observe([reading('five_hour', 1, DAYTIME, { status: 'rejected', resetsAt })]);
  clock = new Date(DAYTIME.getTime() + MINUTE_MS);
  pacer.observe([reading('five_hour', 0.05, clock, { resetsAt: nowSeconds(clock) + 5 * HOUR_S })]);
  assert.equal(pacer.status().pausedUntil, undefined, 'the fresh allowed reading lifted the pause');
  clock = new Date(DAYTIME.getTime() + 20 * MINUTE_MS);
  const verdict = await pacer.admit({ priority: 1, activeRuns: 0 });
  assert.deepEqual(verdict, { allow: true, band: 'daytime' }, 'an idle Bullpen starts P1 work on the recorded-run estimate');
});

test('usage pacing: a reading with no reset time stops counting once a whole window has passed since it was taken', () => {
  const fiveHoursAgo = new Date(DAYTIME.getTime() - 5 * HOUR_S * 1000);
  const weekAgo = new Date(DAYTIME.getTime() - 7 * 24 * HOUR_S * 1000);
  const cases: [string, WindowReading[]][] = [
    ['five-hour at 97%, 5 h old', [reading('five_hour', 0.97, fiveHoursAgo)]],
    ['weekly at 97.5%, 7 days old', [reading('five_hour', 0.1, DAYTIME), reading('seven_day', 0.975, weekAgo)]],
  ];
  for (const [label, readings] of cases) {
    const verdict = decide(input(DAYTIME, { readings, priority: 0 }));
    assert.equal(verdict.allow, true, label);
  }
});

test('BULLPEN-533: an idle ticket start may pass the weekly pace by 5 points once the reading is hours old', () => {
  const ago = (hours: number) => new Date(DAYTIME.getTime() - hours * 60 * MINUTE_MS);
  const readings = (utilization: number, at: Date) => week(utilization, 72).map((item) => ({ ...item, observedAt: at.toISOString() }));
  const run = (at: Date) => [{ startedAt: at.toISOString(), endedAt: at.toISOString() }];
  const cases: [string, boolean, WindowReading[], Partial<PacerInput>][] = [
    ['hours old, just over the line', true, readings(0.69, ago(4)), {}],
    ['not a ticket start', false, readings(0.69, ago(4)), { staleSlack: false }],
    ['reading 20 minutes old', false, readings(0.69, ago(0.34)), {}],
    ['a run already used the slack on this reading', false, readings(0.69, ago(8)), { recentRuns: run(ago(5)) }],
    ['a run older than the reading', true, readings(0.69, ago(4)), { recentRuns: run(ago(5)) }],
    ['a run is active', false, readings(0.69, ago(4)), { activeRuns: 1 }],
    ['more than 5 points over', false, readings(0.75, ago(4)), {}],
  ];
  for (const [name, allow, windows, extra] of cases) {
    assert.equal(verdictFor(windows, { priority: 2, staleSlack: true, ...extra }), allow, name);
  }
});

test('BULLPEN-351: a limit hit with no upcoming reset of its own waits for the recorded five-hour reset, or 30 minutes when that is unknown', () => {
  const now = nowSeconds(DAYTIME);
  const weekly = reading('seven_day', 0.8, DAYTIME, { status: 'allowed_warning', resetsAt: now + 100 * HOUR_S });
  const recorded = reading('five_hour', 0.6, DAYTIME, { resetsAt: now + 2 * HOUR_S });
  const cases: [string, WindowReading[], number, number?][] = [
    ['five-hour reset recorded', [recorded, weekly], now + 2 * HOUR_S + 120],
    ['no five-hour reading', [weekly], now + 30 * 60],
    ['five-hour reset already passed', [reading('five_hour', 0.6, DAYTIME, { resetsAt: now - HOUR_S }), weekly], now + 30 * 60],
    ['the run reports a passed reset and a later one is recorded', [recorded, weekly], now + 2 * HOUR_S + 120, now - HOUR_S],
    ['the run reports a passed reset and none is recorded', [weekly], now + 30 * 60, now - HOUR_S],
  ];
  for (const [name, readings, end, reported] of cases) {
    const db = openDatabase(':memory:');
    const pacer = pacerAt(db, DAYTIME);
    pacer.observe(readings);
    pacer.onLimitHit(reported);
    assert.equal(pacerPause(db), end, name);
  }
});

test('BULLPEN-435: runs started since a fresh reading are charged against the weekly cap before the next start', () => {
  const resetsAt = nowSeconds(DAYTIME) + 5.43 * 24 * HOUR_S;
  const readings = [reading('five_hour', 0.1, DAYTIME), reading('seven_day', 0.425, DAYTIME, { resetsAt })];
  const startedAfter = { startedAt: new Date(DAYTIME.getTime() + MINUTE_MS).toISOString(), endedAt: undefined };
  const startedBefore = { startedAt: new Date(DAYTIME.getTime() - MINUTE_MS).toISOString(), endedAt: undefined };
  const later = new Date(DAYTIME.getTime() + 2 * MINUTE_MS);
  const cases: Array<[string, PacerInput['recentRuns'], true | 'weekly_reserve']> = [
    ['first start on this reading', [], true],
    ['a run the reading already counts', [startedBefore], true],
    ['second start on the same reading', [startedAfter], 'weekly_reserve'],
  ];
  for (const [name, recentRuns, expected] of cases) {
    const decision = decide(input(later, { readings, recentRuns, activeRuns: recentRuns?.length ?? 0 }));
    assert.equal(decision.allow || decision.reason, expected, name);
  }
});

test('BULLPEN-634: a model week left unread while the whole week is fresh cannot refuse a start; the whole week and a rejection still can', () => {
  const ago = (minutes: number) => new Date(DAYTIME.getTime() - minutes * MINUTE_MS);
  const resetsAt = nowSeconds(DAYTIME) + 72 * HOUR_S;
  const old = ago(48 * 60);
  const recentRuns = Array.from({ length: 40 }, () => ({ startedAt: ago(24 * 60).toISOString(), endedAt: ago(23 * 60).toISOString() }));
  const block = reading('five_hour', 0.1, DAYTIME);
  const freshWeek = reading('seven_day', 0.3, DAYTIME, { resetsAt });
  const oldWeek = reading('seven_day', 0.3, old, { resetsAt });
  const opus = (utilization: number, at: Date, extra: Partial<WindowReading> = {}) => reading('seven_day_opus', utilization, at, { resetsAt, ...extra });
  const cases: [string, WindowReading[], number, true | string][] = [
    ['old Opus week, P1', [block, freshWeek, opus(0.5, old)], 1, true],
    ['old Opus week, P2', [block, freshWeek, opus(0.3, old)], 2, true],
    ['old Opus week, P3', [block, freshWeek, opus(0.3, old)], 3, true],
    ['old Opus week, five-hour block unread', [{ ...block, observedAt: ago(16).toISOString() }, freshWeek, opus(0.7, old)], 0, true],
    ['old Opus week at the hard ceiling, P0', [block, freshWeek, opus(0.98, old)], 0, true],
    ['old Sonnet week with a warning', [block, freshWeek, reading('seven_day_sonnet', 0.9, old, { resetsAt, status: 'allowed_warning' })], 2, true],
    ['Opus week read with the whole week', [block, freshWeek, opus(0.9, DAYTIME)], 2, 'weekly_reserve'],
    ['old Opus week that Claude refused', [block, freshWeek, opus(1, old, { status: 'rejected' })], 0, 'usage_paused'],
    ['old whole week beside a fresh block', [block, oldWeek], 2, 'weekly_reserve'],
    ['old whole week beside a fresh Opus week', [block, oldWeek, opus(0.3, DAYTIME)], 2, 'weekly_reserve'],
    ['both weeks old', [block, oldWeek, opus(0.3, old)], 2, 'weekly_reserve'],
  ];
  for (const [name, readings, priority, expected] of cases) {
    const decision = decide(input(DAYTIME, { readings, recentRuns, priority }));
    assert.equal(decision.allow || decision.reason, expected, name);
  }
});

test('BULLPEN-634: the status does not call usage exhausted or tight for a model week left unread', () => {
  const db = openDatabase(':memory:');
  const pacer = pacerAt(db, DAYTIME);
  const resetsAt = nowSeconds(DAYTIME) + 72 * HOUR_S;
  pacer.observe([reading('seven_day_opus', 0.98, new Date(DAYTIME.getTime() - 48 * 60 * MINUTE_MS), { resetsAt })]);
  pacer.observe([reading('five_hour', 0.1, DAYTIME), reading('seven_day', 0.3, DAYTIME, { resetsAt })]);
  const status = pacer.status();
  assert.equal(status.telemetry.state, 'normal');
  assert.match(status.weekly ?? '', /^Week 30% used.*All priorities can start\.$/);
});
