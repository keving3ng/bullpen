import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { QueryFn } from '../leon/agent.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { writeProviderSwitch } from './failover-switches.js';
import { createEssentialOverflow } from './essential-overflow.js';
import { Pacer } from './pacer.js';

const NOW = new Date('2026-12-28T17:00:00Z');
const OAUTH_ENV = { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'oauth' };
const KEY = 'sk-ant-essential';

const REJECTED = {
  type: 'rate_limit_event',
  rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' },
};
const LIMITED = {
  type: 'result',
  subtype: 'success',
  is_error: true,
  result: 'You have hit your limit',
  total_cost_usd: 0,
};
const ANSWERED = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'done',
  total_cost_usd: 0.25,
};
const TOOL_USE = {
  type: 'assistant',
  message: { content: [{ type: 'tool_use', name: 'file', id: 't1' }] },
};
const SPEND_LIMITED = {
  type: 'result',
  subtype: 'success',
  is_error: true,
  result: 'You have reached your specified API usage limits.',
  total_cost_usd: 0,
};

interface Setup {
  subscription: object[];
  onKey?: object[];
  spentUsd?: number;
  switchedOff?: boolean;
  aborted?: boolean;
}

async function call({
  subscription,
  onKey = [ANSWERED],
  spentUsd = 0,
  switchedOff = false,
  aborted = false,
}: Setup) {
  const abortController = new AbortController();
  if (aborted) abortController.abort();
  const db = openDatabase(':memory:');
  if (spentUsd > 0) {
    db.prepare(
      "INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'bullpen', 'overflow_run', ?)",
    ).run(
      NOW.toISOString(),
      JSON.stringify({ runId: 'earlier', costUsd: spentUsd }),
    );
  }
  if (switchedOff) writeProviderSwitch(db, 'anthropic', false, undefined, NOW);
  const seen: Array<{
    env: Record<string, string | undefined>;
    budget: number | undefined;
  }> = [];
  const query: QueryFn = (params) =>
    (async function* () {
      seen.push({
        env: params.options?.env ?? {},
        budget: params.options?.maxBudgetUsd,
      });
      for (const message of params.options?.env?.['ANTHROPIC_API_KEY'] ===
      undefined
        ? subscription
        : onKey)
        yield message as SDKMessage;
    })();
  const overflow = createEssentialOverflow({
    db,
    redactor: new Redactor(),
    caps: {
      apiCreditMonthlyUsd: 100,
      openrouterMonthlyUsd: 25,
      apiCreditReserveUsd: 40,
    },
    tz: 'America/Toronto',
    now: () => NOW,
    getKey: async () => KEY,
  });
  const results: string[] = [];
  for await (const message of overflow.wrap(
    query,
    'router',
  )({ prompt: 'hi', options: { env: OAUTH_ENV, abortController } })) {
    if (message.type === 'result' && message.subtype === 'success')
      results.push(message.result);
  }
  const charges = db
    .prepare(
      "SELECT json_extract(payload, '$.costUsd') AS cost FROM events WHERE kind = 'overflow_run' AND json_extract(payload, '$.workload') = 'router' ORDER BY id",
    )
    .all()
    .map((row) => row['cost']);
  return { results, seen, charges, db, overflow };
}

test('BULLPEN-697: a real subscription limit retries the same call once on the key, budgeted and charged, without the OAuth token', async () => {
  const { results, seen, charges } = await call({
    subscription: [REJECTED, LIMITED],
  });
  assert.deepEqual(results, ['done']);
  assert.deepEqual(seen[1], {
    env: { PATH: '/bin', ANTHROPIC_API_KEY: KEY },
    budget: 5,
  });
  assert.deepEqual(charges, [5, 0.25]);
});

test('BULLPEN-697: an essential call stays on the subscription unless a limit rejected it safely and the credit is open', async () => {
  const cases: [string, Setup, string][] = [
    ['no limit rejection', { subscription: [ANSWERED] }, 'done'],
    ['an error that is no limit', { subscription: [LIMITED] }, LIMITED.result],
    [
      'a tool already ran',
      { subscription: [TOOL_USE, REJECTED, LIMITED] },
      LIMITED.result,
    ],
    [
      '/apicredit off',
      { subscription: [REJECTED, LIMITED], switchedOff: true },
      LIMITED.result,
    ],
    [
      'the amount is spent',
      { subscription: [REJECTED, LIMITED], spentUsd: 100 },
      LIMITED.result,
    ],
  ];
  for (const [name, setup, result] of cases) {
    const { results, seen, charges } = await call(setup);
    assert.deepEqual([results, seen.length, charges], [[result], 1, []], name);
  }
});

test('BULLPEN-697: only a call that the rate limit itself failed moves to the key', async () => {
  const overloaded = { ...LIMITED, api_error_status: 529, result: 'API Error: 529 Overloaded' };
  const onOverage = { ...REJECTED, rate_limit_info: { ...REJECTED.rate_limit_info, isUsingOverage: true } };
  const cases: [string, Setup][] = [
    ['a 529 after a rejection', { subscription: [REJECTED, overloaded] }],
    ['an overloaded reply after a rejection', { subscription: [REJECTED, { type: 'assistant', error: 'overloaded', message: { content: [] } }, { ...LIMITED, result: 'API Error' }] }],
    ['an aborted call', { subscription: [REJECTED, LIMITED], aborted: true }],
    ['extra usage in use', { subscription: [onOverage, LIMITED] }],
  ];
  for (const [name, setup] of cases) {
    const { seen, charges } = await call(setup);
    assert.deepEqual([seen.length, charges], [1, []], name);
  }
});

test('BULLPEN-697: one turn moves to the key at most once', async () => {
  const turn = new AbortController();
  const { overflow } = await call({ subscription: [ANSWERED] });
  let onKey = 0;
  const query: QueryFn = (params) => (async function* () {
    const keyed = params.options?.env?.['ANTHROPIC_API_KEY'] !== undefined;
    if (keyed) onKey += 1;
    for (const message of keyed ? [{ ...LIMITED, result: 'API Error: 500' }] : [REJECTED, LIMITED]) yield message as SDKMessage;
  })();
  for (const resume of ['chat', undefined]) {
    for await (const message of overflow.wrap(query, 'leon_chat')({ prompt: 'hi', options: { env: OAUTH_ENV, abortController: turn, ...(resume === undefined ? {} : { resume }) } })) assert.ok(message);
  }
  assert.equal(onKey, 1);
});

test('BULLPEN-697: essential calls use the reserve, and a spend limit refusal on the key closes the tier and keeps the limit answer', async () => {
  const { results, db } = await call({
    subscription: [REJECTED, LIMITED],
    onKey: [SPEND_LIMITED],
    spentUsd: 80,
  });
  assert.deepEqual(results, [LIMITED.result]);
  assert.ok(
    db
      .prepare(
        "SELECT limit_until_ms FROM failover_switches WHERE provider = 'anthropic'",
      )
      .get()?.['limit_until_ms'],
  );
});

test('BULLPEN-697: the router is admitted during a limit only for a usage refusal after a real rejection', async () => {
  const { overflow } = await call({ subscription: [ANSWERED] });
  const paused = {
    allow: false,
    band: 'daytime',
    reason: 'usage_paused',
    retryAt: undefined,
  } as const;
  assert.equal(overflow.admits(paused, true), true);
  assert.equal(overflow.admits(paused, false), false);
  assert.equal(
    overflow.admits({ ...paused, reason: 'stale_usage' }, true),
    false,
  );
});

test('BULLPEN-697: the pacer reports a limit rejection only until that limit resets', () => {
  const clock = { now: NOW };
  const pacer = new Pacer({ db: openDatabase(':memory:'), redactor: new Redactor(), tz: 'America/Toronto', now: () => clock.now, probe: undefined, limits: { daytime: 1, sprint: 1 } });
  assert.equal(pacer.limitRejected(), false);
  const resetsAt = NOW.getTime() / 1000 + 3600;
  pacer.onLimitHit(resetsAt);
  assert.equal(pacer.limitRejected(), true);
  clock.now = new Date((resetsAt + 3600) * 1000);
  assert.equal(pacer.limitRejected(), false);
});

test('BULLPEN-697: concurrent essential calls cannot both reserve the last of the credit', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const db = openDatabase(':memory:');
  db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'bullpen', 'overflow_run', ?)").run(NOW.toISOString(), JSON.stringify({ runId: 'earlier', costUsd: 95 }));
  let onKey = 0;
  const query: QueryFn = (params) => (async function* () {
    const keyed = params.options?.env?.['ANTHROPIC_API_KEY'] !== undefined;
    if (keyed) onKey += 1;
    for (const message of keyed ? [{ ...ANSWERED, total_cost_usd: 5 }] : [REJECTED, LIMITED]) yield message as SDKMessage;
  })();
  const overflow = createEssentialOverflow({ db, redactor: new Redactor(), caps: { apiCreditMonthlyUsd: 100, openrouterMonthlyUsd: 25 }, tz: 'America/Toronto', now: () => NOW, getKey: async () => new Promise((resolve) => setTimeout(() => resolve(KEY), 5)) });
  const drain = async (): Promise<void> => {
    for await (const message of overflow.wrap(query, 'router')({ prompt: 'hi', options: { env: OAUTH_ENV } })) assert.ok(message);
  };
  await Promise.all([drain(), drain()]);
  assert.equal(onKey, 1);
});
