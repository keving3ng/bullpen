import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WindowReading } from './readings.js';
import { decideProbeVerdict, EXIT_ENABLE, EXIT_KEEP_DISABLED, PROBE_INTERVAL_MS, runProbeCheck } from './probe-verdict.js';
import type { ProbeCheckDeps } from './probe-verdict.js';

function reading(window: WindowReading['window'], utilization: number, source: WindowReading['source'] = 'probe'): WindowReading {
  return { window, utilization, resetsAt: 1_800_000_000, status: 'allowed', observedAt: '2026-12-02T12:00:00.000Z', source };
}

const pair = (fiveHour: number, sevenDay = 0.3): WindowReading[] => [reading('five_hour', fiveHour), reading('seven_day', sevenDay)];

test('enable only when both probes returned rate limits and five_hour moved by less than 0.01', () => {
  assert.deepEqual(decideProbeVerdict(pair(0.42), pair(0.42)), { rateLimits: 'non-null', fiveHourDelta: 0, enable: true });
  const small = decideProbeVerdict(pair(0.42), pair(0.4299));
  assert.equal(small.enable, true);
  assert.ok(Math.abs((small.fiveHourDelta ?? 1) - 0.0099) < 1e-9);
});

test('keep disabled when five_hour moved by 0.01 or more, in either direction', () => {
  assert.equal(decideProbeVerdict(pair(0.42), pair(0.43)).enable, false);
  assert.equal(decideProbeVerdict(pair(0.43), pair(0.42)).enable, false);
  assert.equal(decideProbeVerdict(pair(0.42), pair(0.5)).enable, false);
});

test('keep disabled when either probe returned no rate limits, or five_hour is missing', () => {
  assert.deepEqual(decideProbeVerdict(undefined, pair(0.4)), { rateLimits: 'null', fiveHourDelta: undefined, enable: false });
  assert.deepEqual(decideProbeVerdict(pair(0.4), undefined), { rateLimits: 'null', fiveHourDelta: undefined, enable: false });
  assert.deepEqual(decideProbeVerdict([reading('seven_day', 0.3)], [reading('seven_day', 0.3)]), { rateLimits: 'non-null', fiveHourDelta: undefined, enable: false });
});

interface Harness {
  lines: string[];
  waits: number[];
  probeCalls: number;
  deps: ProbeCheckDeps;
}

function harness(results: Array<WindowReading[] | undefined>, stored: WindowReading[] = []): Harness {
  const h: Harness = {
    lines: [],
    waits: [],
    probeCalls: 0,
    deps: {
      storedReadings: () => stored,
      probe: async () => {
        const result = results[h.probeCalls];
        h.probeCalls += 1;
        return result;
      },
      wait: async (ms) => { h.waits.push(ms); },
      print: (line) => { h.lines.push(line); },
    },
  };
  return h;
}

test('runProbeCheck prints stored readings, probes twice ~20 s apart, and exits 0 on enable', async () => {
  const h = harness([pair(0.42, 0.3), pair(0.421, 0.3)], [reading('five_hour', 0.4, 'coordinator'), reading('seven_day', 0.29, 'leon')]);
  assert.equal(await runProbeCheck(h.deps), EXIT_ENABLE);
  assert.equal(h.probeCalls, 2);
  assert.deepEqual(h.waits, [PROBE_INTERVAL_MS]);
  assert.equal(PROBE_INTERVAL_MS, 20_000);
  assert.ok(h.lines.some((line) => line.startsWith('stored five_hour: 0.4 ')), h.lines.join('\n'));
  assert.ok(h.lines.some((line) => line.startsWith('stored seven_day: 0.29 ')));
  assert.ok(h.lines.includes('probe 1: five_hour=0.42 seven_day=0.3'));
  assert.ok(h.lines.includes('probe 2: five_hour=0.421 seven_day=0.3'));
  assert.deepEqual(h.lines.slice(-3), ['rate_limits: non-null', 'five_hour delta: 0.001', 'VERDICT: enable']);
});

test('runProbeCheck exits 2 with keep-disabled for null rate limits or a moving five_hour', async () => {
  const empty = harness([undefined, undefined]);
  assert.equal(await runProbeCheck(empty.deps), EXIT_KEEP_DISABLED);
  assert.ok(empty.lines.includes('stored five_hour: none'));
  assert.ok(empty.lines.includes('probe 1: null'));
  assert.deepEqual(empty.lines.slice(-3), ['rate_limits: null', 'five_hour delta: n/a', 'VERDICT: keep-disabled']);

  const moving = harness([pair(0.42), pair(0.45)]);
  assert.equal(await runProbeCheck(moving.deps), EXIT_KEEP_DISABLED);
  assert.deepEqual(moving.lines.slice(-3), ['rate_limits: non-null', 'five_hour delta: 0.03', 'VERDICT: keep-disabled']);
});

test('exit codes', () => {
  assert.equal(EXIT_ENABLE, 0);
  assert.equal(EXIT_KEEP_DISABLED, 2);
});
