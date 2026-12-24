import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { buildClaudeArgs } from './coordinator/attempt.js';
import { runChecker } from './coordinator/live-check.js';
import { runtimePartsTable } from './runtime-parts.js';
import { fastModeOffArgs, fastModeOffOptions, RUNTIME_SETTINGS_FLAG } from './runtime-settings.js';
import { isolatedOptions } from './sdk-query.js';
import { judgePendingTurns } from './shadow/judge.js';
import { insertShadowTurn } from './shadow/store.js';
import { openDatabase } from './store/db.js';
import { Redactor } from './store/redact.js';
import { createUsageProbe } from './usage/probe.js';
import type { UsageQueryFn } from './usage/probe.js';
import { reviewerArgs } from './selfdeploy/reviewer.js';

const PIN_JSON = '{"fastMode":false}';

function withFlag<T>(value: string | undefined, body: () => T): T {
  const before = process.env[RUNTIME_SETTINGS_FLAG];
  if (value === undefined) delete process.env[RUNTIME_SETTINGS_FLAG];
  else process.env[RUNTIME_SETTINGS_FLAG] = value;
  try {
    return body();
  } finally {
    if (before === undefined) delete process.env[RUNTIME_SETTINGS_FLAG];
    else process.env[RUNTIME_SETTINGS_FLAG] = before;
  }
}

const SPAWN_SITES: [string, () => { args?: string[]; settings?: unknown }][] = [
  ['coordinator claude', () => ({ args: buildClaudeArgs('p', 'opus', { extraArgs: fastModeOffArgs() }) })],
  ['self-deploy reviewer', () => ({ args: reviewerArgs(fastModeOffArgs()) })],
  ['SDK parts (Tess, audit, blog, shadow)', () => ({ settings: isolatedOptions({ abort: new AbortController(), systemPrompt: 's', model: { model: 'm', effort: 'low' }, maxTurns: 1, serverName: 'x', tools: [], toolNames: [] }).settings })],
];

test('BULLPEN-145, BULLPEN-163: every spawn site pins fast mode off unless the flag is exactly "off"', () => {
  for (const [site, build] of SPAWN_SITES) {
    for (const value of ['on', undefined, '', 'OFF']) {
      const pinned = withFlag(value, build);
      const hasPin = pinned.args === undefined ? JSON.stringify(pinned.settings) === PIN_JSON : pinned.args.join(' ').includes(`--settings ${PIN_JSON}`);
      assert.equal(hasPin, true, `${site} ${String(value)}`);
    }
    for (const value of ['off']) {
      const plain = withFlag(value, build);
      assert.equal(plain.settings, undefined, `${site} ${String(value)}`);
      assert.equal(plain.args?.includes('--settings') ?? false, false, `${site} ${String(value)}`);
    }
  }
  assert.deepEqual(fastModeOffOptions({ [RUNTIME_SETTINGS_FLAG]: 'on' }), { settings: { fastMode: false } });
});

test('BULLPEN-145, BULLPEN-173: the runtime table is built from the constants the code runs on: Opus 5.6 at medium or Haiku 5.5, never Sonnet', () => {
  const table = runtimePartsTable();
  const settings = Object.fromEntries(table.map((row) => [row.part, `${row.model}@${row.effort}`]));
  const opus = 'claude-opus-5-6@medium'; // BULLPEN-173: the live check was claude-sonnet-5-5
  const coordinators = 'claude-opus-5-6 (Haiku at high effort when the ticket asks, never Sonnet)@medium';
  assert.deepEqual(settings, { 'Leon': opus, 'coordinators': coordinators, 'self-deploy reviewer': opus, 'Tess (triage)': 'claude-haiku-5-5@medium', 'audit': opus, 'blog drafts': opus, 'live check': opus });
  assert.deepEqual([...new Set(table.map((row) => row.fastMode))], ['off (pinned)']);
  assert.ok(reviewerArgs([]).join(' ').includes('--model claude-opus-5-6 --effort medium --fallback-model claude-opus-5-5'));
  assert.equal(isolatedOptions({ abort: new AbortController(), systemPrompt: 's', model: { model: 'claude-opus-5-6', effort: 'medium' }, maxTurns: 1, serverName: 'x', tools: [], toolNames: [] }).fallbackModel, 'claude-opus-5-5');
  // BULLPEN-173: an SDK part set up with a Sonnet model throws instead of running it.
  assert.throws(() => isolatedOptions({ abort: new AbortController(), systemPrompt: 's', model: { model: 'claude-sonnet-5-5', effort: 'medium' }, maxTurns: 1, serverName: 'x', tools: [], toolNames: [] }), /Sonnet/);
});

async function withFlagAsync<T>(value: string | undefined, body: () => Promise<T>): Promise<T> {
  const before = process.env[RUNTIME_SETTINGS_FLAG];
  if (value === undefined) delete process.env[RUNTIME_SETTINGS_FLAG];
  else process.env[RUNTIME_SETTINGS_FLAG] = value;
  try {
    return await body();
  } finally {
    if (before === undefined) delete process.env[RUNTIME_SETTINGS_FLAG];
    else process.env[RUNTIME_SETTINGS_FLAG] = before;
  }
}

const SUCCESS = { type: 'result', subtype: 'success', is_error: false, result: '{"verdict":"same","action_diverged":false,"reason":"r"}', session_id: 's' } as unknown as SDKMessage;

/** Each runs its real entry point once with a fake query and returns the options that query was given. */
const QUERY_SITES: [string, () => Promise<Options | undefined>][] = [
  ['usage probe', async () => {
    let seen: Options | undefined;
    const query: UsageQueryFn = (params) => {
      seen = params.options;
      return { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({ rate_limits: {} }), interrupt: async () => undefined } as unknown as ReturnType<UsageQueryFn>;
    };
    await createUsageProbe({ query, env: () => ({}), cwd: '/tmp', db: openDatabase(':memory:'), redactor: new Redactor(), now: () => new Date() })();
    return seen;
  }],
  ['shadow judge', async () => {
    let seen: Options | undefined;
    const db = openDatabase(':memory:');
    insertShadowTurn(db, { fn: 'leon_chat', ts: new Date().toISOString(), prompt: 'p', liveReply: 'a', shadowReply: 'b', liveTools: [], shadowTools: [], liveTokens: 1, shadowTokens: 1, liveMs: 1, shadowMs: 1, advisorCalls: 0 });
    const query = (params: { options?: Options }): AsyncGenerator<SDKMessage> => {
      seen = params.options;
      return (async function* (): AsyncGenerator<SDKMessage> { yield SUCCESS; })();
    };
    await judgePendingTurns({ query: query as never, db, redactor: new Redactor(), cwd: '/tmp', env: () => ({}) });
    return seen;
  }],
  ['live check', async () => {
    let seen: Options | undefined;
    const query = (params: { options?: Options }): AsyncGenerator<SDKMessage> => {
      seen = params.options;
      return (async function* (): AsyncGenerator<SDKMessage> { yield SUCCESS; })();
    };
    const input = { ticket: { id: 'T-1', title: 't', description: 'd', acceptance: 'a' }, origin: 'https://x.invalid', commit: 'c'.repeat(40) };
    await runChecker(input, { query: query as never, fetch: fetch, redact: (text) => text, buildServer: () => ({}) as never });
    return seen;
  }],
];

test('BULLPEN-145, BULLPEN-163: the usage probe, shadow judge and live check pin fast mode off unless the flag is "off"', async () => {
  for (const [site, run] of QUERY_SITES) {
    const options = await withFlagAsync(undefined, run);
    assert.deepEqual(options?.settings, { fastMode: false }, `${site} default`);
    // BULLPEN-173: the shadow judge and the live check (was Sonnet) run Opus 5.6 at medium effort.
    if (site !== 'usage probe') assert.deepEqual([options?.model, options?.effort], ['claude-opus-5-6', 'medium'], site);
    assert.equal((await withFlagAsync('off', run))?.settings, undefined, `${site} off`);
  }
});
