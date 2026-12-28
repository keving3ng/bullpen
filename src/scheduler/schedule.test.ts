import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bandAt, latestFireAtOrBefore, localParts, nextFireAfter, parseSchedule, ScheduleError } from './schedule.js';

const LA = 'America/Los_Angeles';
const TORONTO = 'America/Toronto';
const ALL_DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MINUTE_MS = 60_000;
const SCAN_STEP_MINUTES = 15;
const SCAN_HOURS = 48;

test('parses each grammar form', () => {
  assert.deepEqual(parseSchedule('every 30m'), { kind: 'every', minutes: 30 });
  assert.deepEqual(parseSchedule('daily 23:00'), { kind: 'days', days: ALL_DAYS, hour: 23, minute: 0 });
  assert.deepEqual(parseSchedule('days mon,tue,wed,thu,fri,sat 08:00'), {
    kind: 'days',
    days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
    hour: 8,
    minute: 0,
  });
  assert.deepEqual(parseSchedule('days sun 08:00'), { kind: 'days', days: ['sun'], hour: 8, minute: 0 });
  assert.deepEqual(parseSchedule('monthly 28 03:30'), { kind: 'monthly', day: 28, hour: 3, minute: 30 });
});

test('rejects "every 7m", "monthly 31 08:00", "days xyz 08:00", "daily 24:00"', () => {
  for (const text of ['every 7m', 'monthly 31 08:00', 'days xyz 08:00', 'daily 24:00', 'daily 08:60', 'hourly', '']) {
    assert.throws(() => parseSchedule(text), ScheduleError, text);
  }
});

test('ScheduleError names the bad part', () => {
  assert.throws(() => parseSchedule('days mon,xyz 08:00'), /xyz/);
  assert.throws(() => parseSchedule('monthly 31 08:00'), /31/);
  assert.throws(() => parseSchedule('daily 24:00'), /24:00/);
});

test('localParts reads wall-clock fields in the given zone', () => {
  assert.deepEqual(localParts(new Date('2027-03-14T19:30:00Z'), LA), {
    year: 2027,
    month: 3,
    day: 14,
    hour: 12,
    minute: 30,
    weekday: 'sun',
  });
  assert.equal(localParts(new Date('2027-01-01T05:00:00Z'), TORONTO).hour, 0);
});

test('latest fire for days mon..sat 08:00 on a Sunday is Saturday 08:00', () => {
  const schedule = parseSchedule('days mon,tue,wed,thu,fri,sat 08:00');
  const sundayNoon = new Date('2027-03-07T17:00:00Z');
  assert.equal(localParts(sundayNoon, TORONTO).weekday, 'sun');
  const fire = latestFireAtOrBefore(schedule, sundayNoon, TORONTO);
  assert.equal(fire?.toISOString(), '2027-03-06T13:00:00.000Z');
  assert.deepEqual(
    fire === undefined ? undefined : localParts(fire, TORONTO),
    { year: 2027, month: 3, day: 6, hour: 8, minute: 0, weekday: 'sat' },
  );
});

test('a fire exactly at now counts, one minute earlier does not', () => {
  const schedule = parseSchedule('daily 08:00');
  assert.equal(latestFireAtOrBefore(schedule, new Date('2027-03-06T13:00:00Z'), TORONTO)?.toISOString(), '2027-03-06T13:00:00.000Z');
  assert.equal(latestFireAtOrBefore(schedule, new Date('2027-03-06T12:59:00Z'), TORONTO)?.toISOString(), '2027-03-05T13:00:00.000Z');
});

test('every Nm fires on epoch-aligned multiples of N minutes', () => {
  const fire = latestFireAtOrBefore(parseSchedule('every 30m'), new Date('2027-03-06T13:47:12Z'), TORONTO);
  assert.equal(fire?.toISOString(), '2027-03-06T13:30:00.000Z');
});

test('monthly fires on its day, reaching back to the previous month', () => {
  const schedule = parseSchedule('monthly 15 09:00');
  const fire = latestFireAtOrBefore(schedule, new Date('2027-03-10T12:00:00Z'), TORONTO);
  assert.equal(fire?.toISOString(), '2027-02-15T14:00:00.000Z');
});

test('monthly 1 00:00 on the 31st is found within the 32-day window', () => {
  const schedule = parseSchedule('monthly 1 00:00');
  assert.notEqual(latestFireAtOrBefore(schedule, new Date('2027-03-31T12:00:00Z'), TORONTO), undefined);
});

function distinctFiresOnLocalDay(text: string, tz: string, startUtc: string, month: number, day: number): string[] {
  const schedule = parseSchedule(text);
  const fires = new Set<string>();
  const start = new Date(startUtc).getTime();
  for (let minutes = 0; minutes <= SCAN_HOURS * 60; minutes += SCAN_STEP_MINUTES) {
    const fire = latestFireAtOrBefore(schedule, new Date(start + minutes * MINUTE_MS), tz);
    if (fire === undefined) continue;
    const parts = localParts(fire, tz);
    if (parts.month === month && parts.day === day) fires.add(fire.toISOString());
  }
  return [...fires];
}

test('DST spring-forward: daily 02:30 on 2027-03-14 LA fires at most once', () => {
  const fires = distinctFiresOnLocalDay('daily 02:30', LA, '2027-03-13T08:00:00Z', 3, 14);
  assert.ok(fires.length <= 1, `got ${fires.join(', ')}`);
  const nonexistentDayNoon = new Date('2027-03-14T19:00:00Z');
  const latest = latestFireAtOrBefore(parseSchedule('daily 02:30'), nonexistentDayNoon, LA);
  assert.equal(latest?.toISOString(), '2027-03-13T10:30:00.000Z');
});

test('DST fall-back: daily 01:30 on 2027-11-07 LA fires once', () => {
  const fires = distinctFiresOnLocalDay('daily 01:30', LA, '2027-11-06T08:00:00Z', 11, 7);
  assert.deepEqual(fires, ['2027-11-07T08:30:00.000Z']);
  const secondOneThirtyAm = new Date('2027-11-07T09:45:00Z');
  const latest = latestFireAtOrBefore(parseSchedule('daily 01:30'), secondOneThirtyAm, LA);
  assert.equal(latest?.toISOString(), '2027-11-07T08:30:00.000Z');
});

test('bandAt 22:59 daytime, 23:00 overnight, 07:00 morning, 09:00 daytime', () => {
  const at = (hour: number, minute: number): Date => new Date(Date.UTC(2027, 0, 15, hour + 5, minute));
  assert.equal(bandAt(at(22, 59), TORONTO), 'daytime');
  assert.equal(bandAt(at(23, 0), TORONTO), 'overnight');
  assert.equal(bandAt(at(3, 0), TORONTO), 'overnight');
  assert.equal(bandAt(at(6, 59), TORONTO), 'overnight');
  assert.equal(bandAt(at(7, 0), TORONTO), 'morning');
  assert.equal(bandAt(at(8, 59), TORONTO), 'morning');
  assert.equal(bandAt(at(9, 0), TORONTO), 'daytime');
});

test('once: parses a real local date and fires only at or after it', () => {
  assert.deepEqual(parseSchedule('once 2026-12-04 03:30'), { kind: 'once', year: 2026, month: 12, day: 4, hour: 3, minute: 30 });
  assert.throws(() => parseSchedule('once 2026-02-30 03:30'), ScheduleError);
  assert.throws(() => parseSchedule('once 2026-13-01 03:30'), ScheduleError);
  assert.throws(() => parseSchedule('once 2026-12-04 3:30'), ScheduleError);
  const once = parseSchedule('once 2026-12-04 03:30');
  assert.equal(latestFireAtOrBefore(once, new Date('2026-12-04T08:29:00Z'), TORONTO), undefined);
  assert.equal(latestFireAtOrBefore(once, new Date('2026-12-04T08:30:00Z'), TORONTO)?.toISOString(), '2026-12-04T08:30:00.000Z');
  assert.equal(latestFireAtOrBefore(once, new Date('2026-12-09T00:00:00Z'), TORONTO)?.toISOString(), '2026-12-04T08:30:00.000Z');
});

test('BULLPEN-606: the next fire is strictly after now, for each schedule kind and across a clock change', () => {
  const cases: Array<[schedule: string, now: string, next: string | undefined]> = [
    ['every 30m', '2026-12-28T13:00:00Z', '2026-12-28T13:30:00.000Z'],
    ['daily 08:00', '2026-12-28T12:59:00Z', '2026-12-28T13:00:00.000Z'],
    ['daily 08:00', '2026-12-28T13:00:00Z', '2026-12-29T13:00:00.000Z'],
    ['days sun 08:00', '2026-12-28T13:00:00Z', '2027-01-03T13:00:00.000Z'],
    ['monthly 28 03:30', '2026-12-28T13:00:00Z', '2027-01-28T08:30:00.000Z'],
    ['days sun 02:30', '2027-03-08T12:00:00Z', '2027-03-21T06:30:00.000Z'],
    ['once 2027-01-03 09:00', '2026-12-28T13:00:00Z', '2027-01-03T14:00:00.000Z'],
    ['once 2027-01-03 09:00', '2027-01-03T14:00:00Z', undefined],
  ];
  for (const [schedule, now, next] of cases) {
    assert.equal(nextFireAfter(parseSchedule(schedule), new Date(now), TORONTO)?.toISOString(), next, `${schedule} after ${now}`);
  }
});
