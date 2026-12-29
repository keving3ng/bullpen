import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../store/db.js';
import { chatgptMeter, saveReading } from './chatgpt-meter.js';

const HOUR = 3600;
const WEEK = 168 * HOUR;
const RESET = Date.parse('2027-01-03T05:00:00Z') / 1000;
const at = (seconds: number): Date => new Date(seconds * 1000);
const iso = (seconds: number): string => at(seconds).toISOString();

type Read = [readAt: number, weekUsed: number, weekResetsAt: number];

test('BULLPEN-597: each ended ChatGPT week keeps its last use and the points left unused', () => {
  const cases: [string, Read[], number, [string, number | null, number | null][]][] = [
    ['no reset yet', [[RESET - HOUR, 60, RESET]], RESET - 1, []],
    ['reset passed with no newer reading', [[RESET - 5 * HOUR, 60, RESET], [RESET - HOUR, 72, RESET + 60]], RESET + 60, [[iso(RESET + 60), 72, 28]]],
    ['a late answer still naming the old reset changes nothing', [[RESET - HOUR, 72, RESET], [RESET + 60, 0, RESET + 120]], RESET + 200, [[iso(RESET), 72, 28]]],
    ['the next week is counted apart', [[RESET - HOUR, 90, RESET], [RESET + HOUR, 3, RESET + WEEK]], RESET + 2 * HOUR, [[iso(RESET), 90, 10]]],
    ['ChatGPT reset early', [[RESET - 30 * HOUR, 40, RESET], [RESET - 29 * HOUR, 1, RESET + WEEK]], RESET - 28 * HOUR, [[iso(RESET - 29 * HOUR), 40, 60]]],
    ['an unstarted week whose reset slides is no reset', [[RESET - 9 * HOUR, 0, RESET], [RESET - 8 * HOUR, 0, RESET + HOUR]], RESET, []],
    ['last reading too long before the reset is not a measure', [[RESET - 3 * HOUR, 50, RESET]], RESET, [[iso(RESET), null, null]]],
  ];
  for (const [name, reads, now, expected] of cases) {
    const db = openDatabase(':memory:');
    for (const [readAt, weekUsed, weekResetsAt] of reads) {
      saveReading(db, { weekUsed, weekResetsAt, windowUsed: 0, windowResetsAt: weekResetsAt, usageAllowed: true, hasCredits: false }, at(readAt));
    }
    assert.deepEqual(chatgptMeter(db, at(now)).weeks.map((week) => [week.resetAt, week.usedPercent, week.unusedPoints]), expected, name);
    db.close();
  }
});

test('BULLPEN-597: the meter says when its reading is old and which windows have reset since', () => {
  const db = openDatabase(':memory:');
  const read = RESET - 10 * HOUR;
  saveReading(db, { weekUsed: 50, weekResetsAt: RESET, windowUsed: 20, windowResetsAt: read + HOUR, usageAllowed: true, hasCredits: false }, at(read));
  const cases: [number, boolean, boolean, boolean][] = [
    [read, false, false, false],
    [read + HOUR, false, true, false],
    [read + 3 * HOUR, true, true, false],
    [RESET, true, true, true],
  ];
  for (const [now, stale, fiveHourReset, weekReset] of cases) {
    const limits = chatgptMeter(db, at(now)).limits;
    assert.deepEqual([limits?.stale, limits?.fiveHourReset, limits?.weekReset], [stale, fiveHourReset, weekReset], iso(now));
  }
  db.close();
});
