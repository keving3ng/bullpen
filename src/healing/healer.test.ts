import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { NewEvent } from '../store/events.js';
import { Healer } from './healer.js';
import type { Condition, Finding, FixResult } from './healer.js';

const MINUTE = 60_000;
/** Longer than the 20 ms step timeout the hung-detector test uses; only reached if the detector is not abandoned. */
const LOOP_KEEP_ALIVE_MS = 2_000;

interface World {
  now: number;
  events: NewEvent[];
  notices: Array<{ text: string; ref: string }>;
}

function world(): World {
  return { now: 1_800_000_000_000, events: [], notices: [] };
}

function healerFor(w: World, conditions: Condition[]): Healer {
  return new Healer({
    conditions,
    record: (event) => w.events.push(event),
    notify: async (text, ref) => {
      w.notices.push({ text, ref });
    },
    now: () => w.now,
  });
}

/** A condition whose findings and fix results the test sets. */
function scripted(overrides: Partial<Condition> & { findings: () => Finding[]; results?: FixResult[] }): Condition & { applied: string[] } {
  const applied: string[] = [];
  const results = overrides.results ?? [];
  const condition: Condition & { applied: string[] } = {
    id: 'disk',
    cooldownMs: 5 * MINUTE,
    giveUpAdvice: 'Do something.',
    fixes: ['first', 'second'].map((name, index) => ({
      name,
      async apply() {
        applied.push(name);
        return results[index] ?? { ok: true, detail: `${name} done` };
      },
    })),
    detect: async () => overrides.findings(),
    applied,
    ...overrides,
  };
  return condition;
}

const actions = (w: World): string[] => w.events.filter((event) => event.kind === 'healing').map((event) => `${String(event.payload['action'])}${event.payload['fix'] === undefined ? '' : `:${String(event.payload['fix'])}`}`);

test('fixes run in order, one per cooldown; after the last one healing gives up once and alerts Kevin once', async () => {
  const w = world();
  const finding = { key: 'data', summary: 'data disk at 95%' };
  const condition = scripted({ findings: () => [finding] });
  const healer = healerFor(w, [condition]);
  await healer.check();
  assert.deepEqual(condition.applied, ['first']);
  w.now += MINUTE;
  await healer.check();
  assert.deepEqual(condition.applied, ['first'], 'the cooldown holds the second fix back');
  w.now += 5 * MINUTE;
  await healer.check();
  assert.deepEqual(condition.applied, ['first', 'second']);
  w.now += 5 * MINUTE;
  await healer.check();
  w.now += 5 * MINUTE;
  await healer.check();
  await healer.settled();
  assert.deepEqual(condition.applied, ['first', 'second'], 'no fix runs again after the attempt limit');
  assert.deepEqual(actions(w), ['detected', 'fix:first', 'fix:second', 'gave_up']);
  assert.equal(w.notices.length, 1);
  assert.match(w.notices[0]?.text ?? '', /^Self-check gave up on disk after first, second: data disk at 95%\. Do something\.$/);
});

test('a finding must be seen on `sustain` checks in a row; a short spike does nothing', async () => {
  const w = world();
  let present = true;
  const condition = scripted({ sustain: 3, findings: () => (present ? [{ key: 'container', summary: 'memory at 95%' }] : []) });
  const healer = healerFor(w, [condition]);
  await healer.check();
  await healer.check();
  present = false;
  await healer.check();
  present = true;
  await healer.check();
  await healer.check();
  assert.deepEqual(condition.applied, []);
  assert.deepEqual(actions(w), [], 'nothing recorded for an episode that never reached `sustain`');
  await healer.check();
  assert.deepEqual(condition.applied, ['first']);
});

test('a fix that found nothing to do does not wait out the cooldown', async () => {
  const w = world();
  const condition = scripted({ findings: () => [{ key: 'r1', summary: 'quiet' }], results: [{ ok: false, detail: 'nothing to stop' }] });
  const healer = healerFor(w, [condition]);
  await healer.check();
  await healer.check();
  assert.deepEqual(condition.applied, ['first', 'second']);
});

test('a hold lasts until the condition clears; then a recovered event, and the episode starts over next time', async () => {
  const w = world();
  let present = true;
  const condition = scripted({ findings: () => (present ? [{ key: 'container', summary: 'memory at 97%' }] : []), results: [{ ok: true, detail: 'held', hold: true }] });
  const healer = healerFor(w, [condition]);
  assert.equal(healer.holdReason(), undefined);
  await healer.check();
  assert.equal(healer.holdReason(), 'disk: memory at 97%');
  present = false;
  await healer.check();
  assert.equal(healer.holdReason(), undefined);
  assert.deepEqual(actions(w), ['detected', 'fix:first', 'recovered']);
  present = true;
  await healer.check();
  assert.deepEqual(condition.applied, ['first', 'first'], 'a new episode starts from the first fix');
});

test('holdOnGiveUp holds dispatch once healing gave up; alertOnRecovery tells Kevin once when it clears', async () => {
  const w = world();
  let present = true;
  const condition = scripted({ holdOnGiveUp: true, alertOnRecovery: true, findings: () => (present ? [{ key: 'data', summary: 'disk 99%' }] : []) });
  const healer = healerFor(w, [condition]);
  for (let i = 0; i < 2; i += 1) {
    await healer.check();
    assert.equal(healer.holdReason(), undefined, `no hold before the give-up (check ${i + 1})`);
    w.now += 5 * MINUTE;
  }
  await healer.check();
  assert.equal(healer.holdReason(), 'disk: disk 99%');
  present = false;
  await healer.check();
  await healer.settled();
  assert.equal(healer.holdReason(), undefined);
  assert.deepEqual(w.notices.map((notice) => notice.text.split(':')[0]), ['Self-check gave up on disk after first, second', 'Self-check']);
  assert.match(w.notices[1]?.text ?? '', /disk recovered/);
});

test('a fix that stopped a run sends Kevin one short line naming the run', async () => {
  const w = world();
  const condition = scripted({
    findings: () => [{ key: 'run-1', summary: 'quiet', project: 'vivi', ticket: 'VIVI-9' }],
    results: [{ ok: true, detail: 'restarted the coordinator', stoppedRun: { project: 'vivi', ticket: 'VIVI-9' } }],
  });
  const healer = healerFor(w, [condition]);
  await healer.check();
  await healer.settled();
  assert.deepEqual(w.notices, [{ text: 'Self-check (disk): vivi VIVI-9: restarted the coordinator', ref: 'healing:disk:run-1:first' }]);
  const fix = w.events.find((event) => event.payload['action'] === 'fix');
  assert.equal(fix?.project, 'vivi');
  assert.equal(fix?.ticket, 'VIVI-9');
});

test('a failing detector is one error event per distinct message; a throwing fix counts as an attempt that failed', async () => {
  const w = world();
  let fail = true;
  const broken: Condition = { id: 'memory', cooldownMs: 0, giveUpAdvice: '', fixes: [], detect: async () => { if (fail) throw new Error('cgroup unreadable'); return []; } };
  const throwing: Condition = {
    id: 'leftovers', cooldownMs: 0, giveUpAdvice: '',
    fixes: [{ name: 'boom', apply: async () => { throw new Error('rm failed'); } }],
    detect: async () => [{ key: 'leftovers', summary: '1 leftover' }],
  };
  const healer = healerFor(w, [broken, throwing]);
  await healer.check();
  await healer.check();
  fail = false;
  await healer.check();
  const errors = w.events.filter((event) => event.kind === 'error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.payload['message'], 'cgroup unreadable');
  const fix = w.events.find((event) => event.payload['fix'] === 'boom');
  assert.equal(fix?.payload['ok'], false);
  assert.match(String(fix?.payload['detail']), /fix failed: rm failed/);
});

test('a detector that hangs is abandoned after the step timeout, so one condition cannot stall the others', async () => {
  const w = world();
  const hung: Condition = { id: 'unreachable', cooldownMs: 0, giveUpAdvice: '', fixes: [], detect: () => new Promise(() => undefined) };
  const other = scripted({ findings: () => [{ key: 'data', summary: 'disk 95%' }] });
  const healer = new Healer({ conditions: [hung, other], record: (event) => w.events.push(event), notify: async () => undefined, now: () => w.now, stepTimeoutMs: 20 });
  // The healer's own timeout timer is unref'd (it must not keep Bullpen alive), so with only the hung promise left the
  // runner sees an idle event loop and fails the test. A ref'd timer keeps the loop alive until check() has returned;
  // if the hung detector were not abandoned it would fire first and the test would fail instead of ending silently.
  const keepAlive = setTimeout(() => undefined, LOOP_KEEP_ALIVE_MS);
  try {
    await healer.check();
  } finally {
    clearTimeout(keepAlive);
  }
  assert.deepEqual(other.applied, ['first']);
  assert.match(String(w.events.find((event) => event.kind === 'error')?.payload['message']), /unreachable detector took longer than 20 ms/);
});
