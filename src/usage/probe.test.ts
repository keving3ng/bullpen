import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { createUsageProbe } from './probe.js';
import type { UsageQueryFn } from './probe.js';
import { TimeoutError } from '../async.js';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { QueryFn } from '../leon/agent.js';
import type { UsageRow } from './usage-rows.js';

const NOW = new Date('2026-12-01T17:00:00.000Z');
const SHORT_TIMEOUT_MS = 20;
const HUNG_BOUND_MS = 60_000;

interface FakeState {
  queries: number;
  interrupts: number;
  usageArgs: unknown[];
  options: unknown[];
}

function fakeQuery(usage: () => Promise<unknown>, interrupt?: () => Promise<undefined>): { fn: UsageQueryFn; state: FakeState } {
  const state: FakeState = { queries: 0, interrupts: 0, usageArgs: [], options: [] };
  const fn: UsageQueryFn = (params) => {
    state.queries += 1;
    state.options.push(params.options);
    return {
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: (opts) => {
        state.usageArgs.push(opts);
        return usage() as ReturnType<ReturnType<UsageQueryFn>['usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET']>;
      },
      interrupt: async () => {
        state.interrupts += 1;
        return interrupt === undefined ? undefined : interrupt();
      },
    };
  };
  return { fn, state };
}

function makeProbe(fn: UsageQueryFn, timeoutMs?: number, env: () => Promise<Record<string, string>> = async () => ({ A: 'b' })) {
  const db = openDatabase(':memory:');
  const probe = createUsageProbe({ query: fn, env, cwd: '/tmp', db, redactor: new Redactor(), now: () => NOW, timeoutMs });
  const unavailableEvents = (): number =>
    Number(db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'error' AND payload LIKE '%usage_probe_unavailable%'").get()?.['n']);
  return { probe, unavailableEvents };
}

test('BULLPEN-603: a usage call with no rate limits falls back to one minimal turn, recorded with no ticket (BULLPEN-219)', async () => {
  const { fn } = fakeQuery(async () => ({ rate_limits: null, rate_limits_available: false }));
  const asked: unknown[] = [];
  const info = { status: 'allowed', rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 0.01 }, seven_day: { utilization: 0.02 } } };
  const recorded: UsageRow[] = [];
  const turn = async function* (params: Parameters<QueryFn>[0]): AsyncGenerator<SDKMessage, void> {
    asked.push(params.options);
    yield { type: 'rate_limit_event', rate_limit_info: info, session_id: 's-probe', uuid: 'u-1' } as unknown as SDKMessage;
    yield {
      type: 'result', subtype: 'success', is_error: false, session_id: 's-probe', uuid: 'u-2', total_cost_usd: 0.001,
      modelUsage: { 'claude-haiku-5-5': { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 5 } },
    } as unknown as SDKMessage;
  };
  const probe = createUsageProbe({
    query: fn,
    turn: { query: turn, usageRows: { record: (row) => recorded.push(row) } },
    env: () => ({}),
    cwd: '/tmp',
    db: openDatabase(':memory:'),
    redactor: new Redactor(),
    now: () => NOW,
  });
  const readings = await probe();
  assert.deepEqual(readings?.map((reading) => [reading.window, reading.utilization, reading.source]), [['five_hour', 0.01, 'probe'], ['seven_day', 0.02, 'probe']]);
  assert.equal(probe.lastMiss(), undefined);
  assert.deepEqual(recorded.map((row) => [row.key, row.source, row.ticketId, row.inputTokens, row.outputTokens, row.cacheWriteTokens]), [['s-probe:unattributed:u-2', 'usage_probe', null, 10, 2, 5]]);
  const options = asked[0] as Record<string, unknown>;
  assert.deepEqual([options['maxTurns'], options['tools'], options['mcpServers'], options['settingSources']], [1, [], {}, []]);
});

test('returns percent-normalised readings', async () => {
  const response = { rate_limits: { five_hour: { utilization: 21, resets_at: '2026-12-01T20:00:00Z' } } };
  const { fn, state } = fakeQuery(async () => response);
  const { probe } = makeProbe(fn);
  const readings = await probe();
  assert.deepEqual(readings, [
    { window: 'five_hour', utilization: 0.21, resetsAt: Date.parse('2026-12-01T20:00:00Z') / 1000, status: 'allowed', observedAt: NOW.toISOString(), source: 'probe' },
  ]);
  assert.deepEqual(state.usageArgs, [{ skipBehaviors: true }]);
  const options = state.options[0] as Record<string, unknown>;
  assert.deepEqual(options['tools'], []);
  assert.deepEqual(options['settingSources'], []);
  assert.deepEqual(options['mcpServers'], {});
});

test('BULLPEN-167: a null rate_limits is a miss: logged once with its cause, retried, and the probe recovers', async () => {
  const responses: unknown[] = [{ rate_limits: null, rate_limits_available: false, subscription_type: null }, { rate_limits: null }, { rate_limits: { five_hour: { utilization: 5 } } }];
  const { fn, state } = fakeQuery(async () => responses.shift());
  const { probe, unavailableEvents } = makeProbe(fn);
  assert.equal(await probe(), undefined);
  assert.match(probe.lastMiss() ?? '', /rate_limits_available=false, subscription_type=null\): Claude Code sees no claude.ai plan profile for this token/);
  assert.equal(await probe(), undefined);
  assert.equal(state.queries, 2, 'the next call asks again');
  assert.equal(unavailableEvents(), 1);
  assert.equal(probe.available(), true, 'the pacer keeps refreshing');
  assert.equal((await probe())?.length, 1);
  assert.equal(probe.lastMiss(), undefined, 'a success clears the miss');
});

test('BULLPEN-157: a hung token read times out once and leaves the probe on', async () => {
  const { fn, state } = fakeQuery(async () => ({ rate_limits: { five_hour: { utilization: 5 } } }));
  const { probe, unavailableEvents } = makeProbe(fn, SHORT_TIMEOUT_MS, () => new Promise(() => undefined));
  await assert.rejects(probe(), TimeoutError);
  assert.deepEqual([state.queries, unavailableEvents(), probe.available()], [0, 0, true]);
});

test('a throw disables the probe after one event', async () => {
  const { fn, state } = fakeQuery(async () => {
    throw new Error('boom');
  });
  const { probe, unavailableEvents } = makeProbe(fn);
  assert.equal(await probe(), undefined);
  assert.equal(await probe(), undefined);
  assert.equal(state.queries, 1);
  assert.equal(unavailableEvents(), 1);
});

test('timeout → undefined', async () => {
  const { fn, state } = fakeQuery(() => new Promise<unknown>(() => undefined));
  const { probe, unavailableEvents } = makeProbe(fn, SHORT_TIMEOUT_MS);
  assert.equal(await probe(), undefined);
  assert.equal(state.interrupts, 1);
  assert.equal(unavailableEvents(), 0);
});

test('interrupt always called', async () => {
  const ok = fakeQuery(async () => ({ rate_limits: { five_hour: { utilization: 5 } } }));
  await makeProbe(ok.fn).probe();
  assert.equal(ok.state.interrupts, 1);
  const bad = fakeQuery(async () => {
    throw new Error('boom');
  });
  await makeProbe(bad.fn).probe();
  assert.equal(bad.state.interrupts, 1);
});

test('a hung interrupt does not hang the probe', async () => {
  const { fn, state } = fakeQuery(
    () => new Promise<unknown>(() => undefined),
    () => new Promise<undefined>(() => undefined),
  );
  const { probe } = makeProbe(fn, SHORT_TIMEOUT_MS);
  const settled = await Promise.race([probe(), new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), HUNG_BOUND_MS))]);
  assert.equal(settled, undefined);
  assert.equal(state.interrupts, 1);
});
