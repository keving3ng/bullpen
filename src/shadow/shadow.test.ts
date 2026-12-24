import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { Options, SDKMessage, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { QueryFn } from '../leon/agent.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { isReservedJobName, listJobs, syncShadowJudgeJob } from '../store/jobs.js';
import { Redactor } from '../store/redact.js';
import { learnedChangedLine } from '../audit/report.js';
import { createShadowJudgeRunner, judgePendingTurns, judgePrompt, parseJudgeAnswer, verdictForShadow } from './judge.js';
import { createShadow } from './runner.js';
import type { LiveTurn, ShadowDeps } from './runner.js';
import { SHADOW_ADVISOR_MODEL, SHADOW_OFF, SHADOW_RETENTION_DAYS } from './settings.js';
import type { ShadowSettings } from './settings.js';
import { insertShadowTurn, pruneShadowTurns, shadowTokensToday, unjudgedTurns } from './store.js';
import type { ShadowTurnRecord } from './store.js';
import { NOT_EXECUTED_TEXT, stubTools } from './tools.js';
import { shadowReport } from './report.js';
import { meteredQuery, modelCallReport } from '../usage/model-calls.js';
import { perTurnTotals } from '../usage/turn-cost.js';

const NOW = new Date('2026-12-10T15:00:00Z');
const ON: ShadowSettings = { functions: ['leon_chat'], dailyTokenCap: 1000 };
const SECRET = 'sk-ant-oat-shadow-secret-value';

function result(text: string, tokens: number): SDKMessage {
  const modelUsage = { 'claude-haiku-5-5': { inputTokens: 400, outputTokens: 50, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.001 }, 'claude-opus-5-6': { inputTokens: 600, outputTokens: 60, cacheReadInputTokens: 30, cacheCreationInputTokens: 10, costUSD: 0.004 } };
  return { type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: tokens - 10, output_tokens: 10 }, total_cost_usd: 0.005, modelUsage } as unknown as SDKMessage;
}

function advisorBlock(): SDKMessage {
  return { type: 'assistant', message: { content: [{ type: 'text', text: 'Which ticket first?' }, { type: 'server_tool_use', name: 'advisor', input: {} }] } } as unknown as SDKMessage;
}

let liveSendCount = 0;
const SEND_TOOL: SdkMcpToolDefinition = {
  name: 'send_message',
  description: 'sends a Telegram message',
  inputSchema: { text: z.string() },
  handler: async () => { liveSendCount += 1; return { content: [{ type: 'text', text: 'sent' }] }; },
};
const READ_TOOL: SdkMcpToolDefinition = {
  name: 'list_queue',
  description: 'reads the queue',
  inputSchema: { project: z.string() },
  handler: async () => ({ content: [{ type: 'text', text: 'live queue: POUR-1' }] }),
};

const LIVE: LiveTurn = {
  fn: 'leon_chat', prompt: `status?\nmy key is ${SECRET}`, reply: 'Two tickets ready.', tokens: 900, ms: 1200, costUsd: 0.05,
  tools: [{ name: 'list_queue', input: { project: 'pour' }, output: 'live queue: POUR-1' }],
};

interface Harness {
  db: DatabaseSync;
  seen: Options[];
  deps: ShadowDeps;
}

/** The scripted candidate calls each (name, input) through the tools it was given, then answers. */
function harness(options: { settings?: ShadowSettings; calls?: Array<[string, unknown]>; fail?: Error; admit?: boolean; messages?: SDKMessage[] } = {}): Harness {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  redactor.register(SECRET);
  const seen: Options[] = [];
  let given: SdkMcpToolDefinition[] = [];
  const query: QueryFn = (params) => {
    seen.push(params.options ?? {});
    return (async function* (): AsyncGenerator<SDKMessage> {
      if (options.fail !== undefined) throw options.fail;
      for (const message of options.messages ?? []) yield message;
      for (const [name, input] of options.calls ?? []) await given.find((tool) => tool.name === name)?.handler(input as Record<string, unknown>, {});
      yield result('Shadow reply.', 500);
    })();
  };
  const deps: ShadowDeps = {
    query, db, redactor, settings: options.settings ?? ON, tools: [SEND_TOOL, READ_TOOL], systemPrompt: 'persona',
    env: () => ({}), cwd: '/data', now: () => NOW, admit: async () => options.admit ?? true,
    buildServer: (tools) => { given = tools; return createSdkMcpServer({ name: 'bullpen', version: '1.0.0', tools }); },
  };
  return { db, seen, deps };
}

function waitForRow(db: DatabaseSync): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (Number(db.prepare('SELECT COUNT(*) AS n FROM shadow_turns').get()?.['n']) > 0) { clearInterval(timer); resolve(); }
      else if (Date.now() - started > 3000) { clearInterval(timer); reject(new Error('no shadow row')); }
    }, 5);
  });
}

test('BULLPEN-129: shadow mode is off by default and a turn of a function that is not named runs nothing', async () => {
  const h = harness({ settings: SHADOW_OFF });
  createShadow(h.deps).observe(LIVE);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(h.seen.length, 0);
  assert.equal(Number(h.db.prepare('SELECT COUNT(*) AS n FROM shadow_turns').get()?.['n']), 0);
});

test('BULLPEN-129: the candidate is Haiku with the SDK advisor set to Opus, no resume, and its tools never reach a live handler', async () => {
  const h = harness({ messages: [advisorBlock(), advisorBlock()], calls: [['send_message', { text: 'hi' }], ['list_queue', { project: 'pour' }]] });
  createShadow(h.deps).observe(LIVE);
  await waitForRow(h.db);
  const options = h.seen[0];
  assert.deepEqual([options?.model, options?.effort], ['claude-haiku-5-5', 'high']);
  // BULLPEN-129: the advisor setting must not drop the fast-mode pin (BULLPEN-145) that every spawn carries.
  assert.deepEqual(options?.settings, { fastMode: false, advisorModel: SHADOW_ADVISOR_MODEL });
  assert.equal(options?.resume, undefined);
  assert.equal(options?.persistSession, false);
  assert.deepEqual(options?.tools, []);
  const [turn] = unjudgedTurns(h.db, 5);
  assert.deepEqual([turn?.shadowReply, turn?.liveReply, turn?.shadowTokens, turn?.liveTokens, turn?.advisorCalls], ['Shadow reply.', 'Two tickets ready.', 500, 900, 2]);
  assert.deepEqual([turn?.advisorTokens, turn?.advisorCostUsd, turn?.shadowCostUsd, turn?.liveCostUsd], [700, 0.004, 0.005, 0.05], 'only the advisor model counts as advisor use');
  const [event] = listEvents(h.db, 0, 10).filter((entry) => entry.kind === 'advisor');
  assert.deepEqual((event?.payload['calls'] as Array<{ reason: string }>).map((call) => call.reason), ['Which ticket first?', 'Which ticket first?'], 'each call is logged with its reason');
  assert.doesNotMatch(turn?.prompt ?? '', new RegExp(SECRET), 'secrets are redacted before storing');
  assert.equal(liveSendCount, 0);
  assert.deepEqual(turn?.shadowTools.map((call) => [call.name, call.output]), [['send_message', undefined], ['list_queue', 'live queue: POUR-1']]);
});

test('BULLPEN-129: stubbed tools record every call, replay a result the live turn also got, and answer anything else as not executed', async () => {
  const calls: Array<{ name: string; input: unknown; output?: string }> = [];
  const tools = stubTools([SEND_TOOL, READ_TOOL], LIVE.tools, calls);
  const read = await tools[1]?.handler({ project: 'pour' }, {});
  const other = await tools[1]?.handler({ project: 'other' }, {});
  const send = await tools[0]?.handler({ text: 'hello' }, {});
  const text = (value: typeof read): string => (value?.content[0]?.type === 'text' ? value.content[0].text : '');
  assert.deepEqual([text(read), text(other), text(send)], ['live queue: POUR-1', NOT_EXECUTED_TEXT, NOT_EXECUTED_TEXT]);
  assert.deepEqual(calls.map((call) => [call.name, call.input]), [['list_queue', { project: 'pour' }], ['list_queue', { project: 'other' }], ['send_message', { text: 'hello' }]]);
  assert.equal(liveSendCount, 0, 'the live send handler never ran');
});

test('BULLPEN-129: a shadow run that fails is stored as a failed row, the caller sees nothing, and a denied or capped run starts nothing', async () => {
  const failing = harness({ fail: new Error(`boom ${SECRET}`) });
  createShadow(failing.deps).observe(LIVE);
  await waitForRow(failing.db);
  const row = failing.db.prepare('SELECT error FROM shadow_turns').get();
  assert.match(String(row?.['error']), /boom/);
  assert.doesNotMatch(String(row?.['error']), new RegExp(SECRET));
  const denied = harness({ admit: false });
  createShadow(denied.deps).observe(LIVE);
  const capped = harness();
  insertShadowTurn(capped.db, record({ shadowTokens: 1000, ts: NOW.toISOString() }));
  createShadow(capped.deps).observe(LIVE);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(denied.seen.length + capped.seen.length, 0);
});

function record(extra: Partial<ShadowTurnRecord> = {}): ShadowTurnRecord {
  return {
    fn: 'leon_chat', ts: NOW.toISOString(), prompt: 'status?', liveReply: 'live', shadowReply: 'shadow', liveTools: [], shadowTools: [],
    liveTokens: 100, shadowTokens: 50, liveMs: 10, shadowMs: 20, advisorCalls: 0, ...extra,
  };
}

test('BULLPEN-129: the daily token total counts only today, and turns past the retention limit are deleted', () => {
  const db = openDatabase(':memory:');
  const old = new Date(NOW.getTime() - (SHADOW_RETENTION_DAYS + 1) * 86_400_000).toISOString();
  insertShadowTurn(db, record({ ts: old, shadowTokens: 70 }));
  insertShadowTurn(db, record({ ts: NOW.toISOString(), shadowTokens: 30 }));
  assert.equal(shadowTokensToday(db, NOW), 30);
  assert.equal(pruneShadowTurns(db, NOW), 1);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM shadow_turns').get()?.['n']), 1);
});

test('BULLPEN-129: the judge never labels which reply is live, and maps its A/B verdict back to the candidate for either order', () => {
  const db = openDatabase(':memory:');
  for (const id of [2, 3]) {
    const prompt = judgePrompt({ ...record(), id, liveReply: 'REPLY-ONE', shadowReply: 'REPLY-TWO' });
    assert.doesNotMatch(prompt, /\b(live|shadow|candidate)\b/i);
    assert.equal(prompt.indexOf('REPLY-ONE') < prompt.indexOf('REPLY-TWO'), id % 2 === 0, 'live is A on even ids only');
  }
  assert.deepEqual(
    [verdictForShadow({ verdict: 'a_better' }, { id: 2 }), verdictForShadow({ verdict: 'a_better' }, { id: 3 }), verdictForShadow({ verdict: 'b_better' }, { id: 2 }), verdictForShadow({ verdict: 'same' }, { id: 3 })],
    ['worse', 'better', 'better', 'same'],
  );
  assert.throws(() => parseJudgeAnswer('no json here'));
});

test('BULLPEN-129: the nightly judge stores a verdict and reason per turn, skips an unusable answer, and the runner idles with nothing to judge', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const first = insertShadowTurn(db, record());
  const second = insertShadowTurn(db, record());
  const answers = ['{"verdict":"same","action_diverged":false,"reason":"Equivalent."}', 'not json'];
  const query: QueryFn = () => (async function* (): AsyncGenerator<SDKMessage> { yield result(answers.shift() ?? '', 10); })();
  assert.equal(await judgePendingTurns({ query, db, redactor, cwd: '/data', env: () => ({}) }), 1);
  assert.deepEqual(unjudgedTurns(db, 5).map((turn) => turn.id), [second]);
  const row = db.prepare('SELECT verdict, reason FROM shadow_turns WHERE id = ?').get(first);
  assert.deepEqual([row?.['verdict'], row?.['reason']], ['same', 'Equivalent.']);
  assert.equal(listEvents(db, 0, 10).filter((event) => event.kind === 'warn').length, 1);
  let judged = 0;
  const runner = createShadowJudgeRunner({ db, pacer: { admit: async () => ({ allow: true, band: 'overnight' }) }, activeRuns: () => 0, judge: async () => { judged += 1; return 0; } });
  const stub = { id: 1, name: 'shadow-judge', kind: 'shadow_judge', schedule: 'daily 04:00', prompt: '', delivery: 'none', active: true, directiveId: undefined, lastFireAt: undefined } as const;
  assert.equal(await runner(stub, NOW), 'ok');
  db.prepare('UPDATE shadow_turns SET verdict = ?').run('same');
  assert.equal(await runner(stub, NOW), 'skipped');
  assert.equal(judged, 1);
});

test('BULLPEN-129: the judge job exists only while shadow mode is on, and the brief line reports the shadow result', () => {
  const db = openDatabase(':memory:');
  syncShadowJudgeJob(db, true);
  syncShadowJudgeJob(db, true);
  assert.deepEqual(listJobs(db, false).map((job) => [job.name, job.kind, job.schedule]), [['shadow-judge', 'shadow_judge', 'daily 04:00']]);
  assert.equal(isReservedJobName('shadow-judge'), true);
  const id = insertShadowTurn(db, record({ ts: '2026-12-10T10:00:00.000Z' }));
  db.prepare("UPDATE shadow_turns SET verdict = 'better', action_diverged = 1 WHERE id = ?").run(id);
  assert.equal(learnedChangedLine(db, NOW), 'Learned / changed: shadow 1 turns (1 judged: 1 better, 0 same, 0 worse, 1 acted differently).');
  syncShadowJudgeJob(db, false);
  assert.deepEqual(listJobs(db, false), []);
});

test('BULLPEN-129: the eval report compares quality, cost per turn, latency and advisor call rate, leaving failed runs out of the means', () => {
  const db = openDatabase(':memory:');
  const verdicts = ['better', 'same', 'worse', 'same'];
  for (const [index, verdict] of verdicts.entries()) {
    const id = insertShadowTurn(db, record({ advisorCalls: index === 0 ? 2 : 0, liveCostUsd: 0.1, shadowCostUsd: 0.02, advisorCostUsd: index === 0 ? 0.04 : 0, liveMs: 1000 * (index + 1), shadowMs: 500 }));
    db.prepare('UPDATE shadow_turns SET verdict = ?, action_diverged = ? WHERE id = ?').run(verdict, index === 2 ? 1 : 0, id);
  }
  insertShadowTurn(db, record({ error: 'boom', liveCostUsd: 9 }));
  insertShadowTurn(db, record({ shadowCostUsd: 9, advisorCostUsd: 9, liveMs: 3000, shadowMs: 500 }));
  const report = shadowReport(db, '2026-12-01T00:00:00.000Z');
  assert.deepEqual([report.turns, report.failed, report.judged, report.better, report.same, report.worse, report.actedDifferently], [6, 1, 4, 1, 2, 1, 1]);
  assert.deepEqual([report.advisorTurnRate, report.advisorCallsPerTurn], [0.2, 0.4]);
  assert.deepEqual([report.pricedTurns, report.liveCostPerTurn, report.candidateCostPerTurn, report.advisorCostPerTurn], [4, 0.1, 0.02, 0.01], 'a turn of unknown live cost counts on neither side');
  assert.deepEqual([report.liveMs, report.candidateMs], [{ p50: 3000, p90: 4000 }, { p50: 500, p90: 500 }]);
});

test('BULLPEN-161: a metered query passes every message through, logs one model_call per result, and the report sums each workload', async () => {
  const db = openDatabase(':memory:');
  const failed = { type: 'result', subtype: 'error_max_turns', is_error: true, errors: [], total_cost_usd: 0.002, modelUsage: {} } as unknown as SDKMessage;
  const replies = [[result('first', 100)], [result('second', 100)], [failed]];
  const query: QueryFn = () => (async function* (): AsyncGenerator<SDKMessage> { yield* replies.shift() ?? []; })();
  const judge = meteredQuery(query, db, new Redactor(), 'shadow_judge');
  const seen: SDKMessage[] = [];
  for (let i = 0; i < 3; i += 1) for await (const message of judge({ prompt: 'secret prompt', options: {} })) seen.push(message);
  assert.equal(seen.length, 3);
  const logged = listEvents(db, 0, 10).filter((event) => event.kind === 'model_call');
  assert.deepEqual(logged.map((event) => event.payload['ok']), [true, true, false]);
  assert.deepEqual(logged[0]?.payload['models'], ['claude-haiku-5-5', 'claude-opus-5-6'], 'an advisor model counts with its executor');
  assert.doesNotMatch(JSON.stringify(logged), /secret prompt|first/, 'numbers only, never the prompt or the reply');
  const [row] = modelCallReport(db, new Date(Date.now() + 1000), 30);
  assert.deepEqual(
    [row?.workload, row?.calls, row?.inputTokens.p50, row?.outputTokens.p50, row?.costPerCallUsd, row?.monthlyUsd],
    ['shadow_judge', 3, 1040, 110, 0.004, 0.01],
  );
});

test('BULLPEN-129: a resumed session records each turn at its own cost, and a turn without a starting point at none', async () => {
  const db = openDatabase(':memory:');
  const usage = (inputTokens: number): object => ({ 'claude-opus-5-6': { inputTokens, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0 } });
  const sums: Array<[number, number] | undefined> = [[1, 100], [1.5, 160], undefined, [4, 400], [4.25, 410], [0, 0], [5, 500]];
  const query: QueryFn = () => (async function* (): AsyncGenerator<SDKMessage> {
    const sum = sums.shift();
    if (sum !== undefined) yield { ...result('ok', 20), session_id: 's1', total_cost_usd: sum[0], modelUsage: usage(sum[1]) } as unknown as SDKMessage;
  })();
  const leon = meteredQuery(perTurnTotals(query, db), db, new Redactor(), 'leon_chat');
  const costs: unknown[] = [];
  for (const resume of [undefined, 's1', 's1', 's1', 's1', 's1', 's1']) {
    for await (const message of leon({ prompt: 'hi', options: resume === undefined ? {} : { resume } })) costs.push(message.type === 'result' ? message.total_cost_usd : 'other');
  }
  assert.deepEqual(costs, [1, 0.5, undefined, 0.25, undefined, undefined], 'unknown after a turn without a result, and after a sum that fell to zero');
  const logged = listEvents(db, 0, 10).filter((event) => event.kind === 'model_call');
  assert.deepEqual(logged.map((event) => [event.payload['cost_usd'], event.payload['input_tokens']]), [[1, 100], [0.5, 60], [0.25, 10]]);
});
