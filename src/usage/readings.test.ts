import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../store/db.js';
import { latestReadings, readingsFromRateLimitInfo, readingsFromUsageResponse, recordReadings } from './readings.js';

const AT = '2026-12-01T17:00:00.000Z';
const NOW = new Date(AT);
const RESETS_AT = 1796183400;

test('normalises 0.21 fraction and 21 percent to 0.21', () => {
  const info = {
    status: 'allowed',
    resetsAt: RESETS_AT,
    rateLimitType: 'five_hour',
    unifiedWindows: { five_hour: { utilization: 0.21, resetsAt: RESETS_AT, status: 'allowed' } },
  };
  assert.deepEqual(readingsFromRateLimitInfo(info, 'coordinator', AT), [
    { window: 'five_hour', utilization: 0.21, resetsAt: RESETS_AT, status: 'allowed', observedAt: AT, source: 'coordinator' },
  ]);
  const resp = { rate_limits: { five_hour: { utilization: 21, resets_at: '2026-12-01T20:00:00Z' }, seven_day: null } };
  assert.deepEqual(readingsFromUsageResponse(resp, AT), [
    { window: 'five_hour', utilization: 0.21, resetsAt: Date.parse('2026-12-01T20:00:00Z') / 1000, status: 'allowed', observedAt: AT, source: 'probe' },
  ]);
});

test('null rate_limits → undefined', () => {
  assert.equal(readingsFromUsageResponse({ rate_limits_available: false, rate_limits: null }, AT), undefined);
  assert.equal(readingsFromUsageResponse(null, AT), undefined);
  assert.equal(readingsFromUsageResponse({}, AT), undefined);
});

test('rate-limit info is read defensively', () => {
  assert.deepEqual(readingsFromRateLimitInfo(undefined, 'leon', AT), []);
  assert.deepEqual(readingsFromRateLimitInfo('x', 'leon', AT), []);
  assert.deepEqual(readingsFromRateLimitInfo({ status: 'allowed', rateLimitType: 'overage', utilization: 0.5 }, 'leon', AT), []);
  // No utilization anywhere for an allowed window: nothing to record.
  assert.deepEqual(readingsFromRateLimitInfo({ status: 'allowed', rateLimitType: 'five_hour' }, 'leon', AT), []);
  // A warning without utilization uses surpassedThreshold as a lower bound.
  assert.deepEqual(readingsFromRateLimitInfo({ status: 'allowed_warning', rateLimitType: 'seven_day', surpassedThreshold: 0.75 }, 'leon', AT), [
    { window: 'seven_day', utilization: 0.75, resetsAt: undefined, status: 'allowed_warning', observedAt: AT, source: 'leon' },
  ]);
  // A rejected window with no utilization is recorded as fully used, so the pause is not lost.
  assert.deepEqual(readingsFromRateLimitInfo({ status: 'rejected', resetsAt: RESETS_AT, rateLimitType: 'five_hour' }, 'coordinator', AT), [
    { window: 'five_hour', utilization: 1, resetsAt: RESETS_AT, status: 'rejected', observedAt: AT, source: 'coordinator' },
  ]);
  // The top-level status and resetsAt belong to rateLimitType only, never to other unified windows.
  const info = {
    status: 'allowed_warning',
    resetsAt: 1796700000,
    rateLimitType: 'seven_day',
    utilization: 0.85,
    unifiedWindows: { five_hour: { utilization: 0.3, resetsAt: RESETS_AT }, seven_day_opus: { utilization: 'high' }, bogus: { utilization: 0.1 } },
  };
  assert.deepEqual(readingsFromRateLimitInfo(info, 'leon', AT), [
    { window: 'five_hour', utilization: 0.3, resetsAt: RESETS_AT, status: 'allowed', observedAt: AT, source: 'leon' },
    { window: 'seven_day', utilization: 0.85, resetsAt: 1796700000, status: 'allowed_warning', observedAt: AT, source: 'leon' },
  ]);
});

test('latestReadings keeps one reading per window and zeroes windows that have reset', () => {
  const db = openDatabase(':memory:');
  const past = Math.floor(NOW.getTime() / 1000) - 1;
  const future = Math.floor(NOW.getTime() / 1000) + 3600;
  recordReadings(db, [{ window: 'five_hour', utilization: 0.2, resetsAt: future, status: 'allowed', observedAt: AT, source: 'leon' }]);
  recordReadings(db, [
    { window: 'five_hour', utilization: 0.4, resetsAt: future, status: 'allowed_warning', observedAt: AT, source: 'coordinator' },
    { window: 'seven_day', utilization: 1, resetsAt: past, status: 'rejected', observedAt: AT, source: 'coordinator' },
    { window: 'seven_day_opus', utilization: 0.5, resetsAt: undefined, status: 'allowed', observedAt: AT, source: 'probe' },
  ]);
  assert.deepEqual(latestReadings(db, NOW), [
    { window: 'five_hour', utilization: 0.4, resetsAt: future, status: 'allowed_warning', observedAt: AT, source: 'coordinator' },
    { window: 'seven_day', utilization: 0, resetsAt: past, status: 'allowed', observedAt: AT, source: 'coordinator' },
    { window: 'seven_day_opus', utilization: 0.5, resetsAt: undefined, status: 'allowed', observedAt: AT, source: 'probe' },
  ]);
});
