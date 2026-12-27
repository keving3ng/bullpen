import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { Pacer } from './pacer.js';
import { nowSeconds, readingsFromRateLimitInfo, readingsFromUsageResponse } from './readings.js';
import type { WindowReading } from './readings.js';

const DAYTIME = new Date('2026-12-01T17:00:00Z');
const HOUR_MS = 3_600_000;
const DAY_S = 86_400;
const EARLIER = new Date(DAYTIME.getTime() - HOUR_MS);
const WEEK_RESET = nowSeconds(DAYTIME) + DAY_S;
const RUN = { priority: 2, activeRuns: 1 };

function report(at: Date, windows: Record<string, unknown>): WindowReading[] {
  return readingsFromRateLimitInfo({ status: 'allowed', rateLimitType: 'seven_day', resetsAt: WEEK_RESET, unifiedWindows: windows }, 'coordinator', at.toISOString());
}

function week(utilization: number, status = 'allowed'): Record<string, unknown> {
  return { utilization, resetsAt: WEEK_RESET, status };
}

function maxReport(at: Date, fiveHour: number, status = 'allowed'): WindowReading[] {
  return report(at, { five_hour: { utilization: fiveHour, resetsAt: nowSeconds(DAYTIME) + 3600, status }, seven_day: week(0.3) });
}

function withPacer(run: (pacer: Pacer) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weekly-only-'));
    const db = openDatabase(join(dir, 'bullpen.db'));
    try {
      await run(new Pacer({ db, redactor: new Redactor(), tz: 'America/Toronto', now: () => DAYTIME, probe: undefined }));
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('BULLPEN-587: a weekly-only report replaces an old five-hour row', withPacer(async (pacer) => {
  pacer.observe(maxReport(EARLIER, 0.9));
  pacer.observe(report(DAYTIME, { seven_day: week(0.3) }));
  assert.equal((await pacer.admit(RUN)).allow, true);
  assert.equal(pacer.status().telemetry.state, 'normal');
  assert.deepEqual(pacer.status().windows.map((reading) => reading.window), ['seven_day']);
}));

test('BULLPEN-588: with no five-hour window an hour-old weekly reading does not cut the run count', withPacer(async (pacer) => {
  pacer.observe(report(EARLIER, { seven_day: week(0.3) }));
  assert.equal((await pacer.admit(RUN)).allow, true);
  assert.equal(pacer.status().telemetry.state, 'normal');
}));

test('BULLPEN-588: near the weekly ceiling an hour-old reading is not trusted', withPacer(async (pacer) => {
  pacer.observe(report(EARLIER, { seven_day: week(0.92) }));
  assert.equal(pacer.status().telemetry.state, 'degraded');
}));

test('BULLPEN-587: with no five-hour window an hours-old weekly reading is still careful', withPacer(async (pacer) => {
  pacer.observe(report(new Date(DAYTIME.getTime() - 4 * HOUR_MS), { seven_day: week(0.3) }));
  const decision = await pacer.admit(RUN);
  assert.equal(decision.allow ? 'allowed' : decision.reason, 'stale_usage');
}));

test('BULLPEN-587: a five-hour window that comes back is enforced again', withPacer(async (pacer) => {
  pacer.observe(report(EARLIER, { seven_day: week(0.3) }));
  pacer.observe(maxReport(DAYTIME, 0.6));
  const decision = await pacer.admit(RUN);
  assert.equal(decision.allow ? 'allowed' : decision.reason, 'daytime_reserve');
}));

test('BULLPEN-587: the weekly ceiling still blocks without a five-hour window', withPacer(async (pacer) => {
  pacer.observe(report(DAYTIME, { seven_day: week(0.98) }));
  const decision = await pacer.admit(RUN);
  assert.equal(decision.allow ? 'allowed' : decision.reason, 'weekly_reserve');
}));

test('BULLPEN-587: a five-hour rejection pause is lifted when the window is gone', withPacer(async (pacer) => {
  pacer.observe(maxReport(EARLIER, 1, 'rejected'));
  pacer.observe(report(DAYTIME, { seven_day: week(0.3) }));
  assert.equal((await pacer.admit(RUN)).allow, true);
}));

test('BULLPEN-587: only a complete report without five_hour marks the window gone', () => {
  const at = DAYTIME.toISOString();
  const marked = (readings: WindowReading[] | undefined): boolean => readings?.some((reading) => reading.noFiveHour === true) === true;
  assert.equal(marked(report(DAYTIME, { five_hour: null, seven_day: week(0.3) })), true);
  assert.equal(marked(report(DAYTIME, { five_hour: {}, seven_day: week(0.3) })), false);
  assert.equal(marked(readingsFromRateLimitInfo({ status: 'allowed', rateLimitType: 'seven_day', utilization: 0.3 }, 'leon', at)), false);
  assert.equal(marked(readingsFromUsageResponse({ rate_limits: { five_hour: null, seven_day: { utilization: 30 } } }, at)), true);
  assert.equal(marked(readingsFromUsageResponse({ rate_limits: { five_hour: {}, seven_day: { utilization: 30 } } }, at)), false);
});
