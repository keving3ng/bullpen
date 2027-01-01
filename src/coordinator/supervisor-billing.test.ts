import { NO_USAGE_FLOOR_USD } from '../usage/token-cost.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeLiveOverride } from '../store/live-overrides.js';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { StoredEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { createDirective } from '../directives.js';
import { ticketFingerprint } from '../triage/approval.js';
import type { FailoverCaps } from '../usage/failover.js';
import { handleOwnerCommand } from '../owner-commands.js';
import type { AgentRunReport } from '../clients/workbench.js';
import type { ProjectDeploy } from '../config.js';
import { Pacer } from '../usage/pacer.js';
import type { PacerDenial } from '../usage/pacer.js';
import { recordReadings } from '../usage/readings.js';
import { overflowCapHandler } from '../messaging/notice-text.js';
import { createNotifier } from '../messaging/notifier.js';
import type { Notice, Notifier } from '../messaging/notifier.js';
import { KegError } from '../clients/keg.js';
import { WorkbenchError } from '../clients/workbench.js';
import { kegCredentialTtlSeconds, MAX_KEG_CREDENTIAL_TTL_SECONDS, Supervisor } from './supervisor.js';
import type { RunSummary } from './supervisor.js';
import { TICKET_ID, QUEUE_DISPATCH, CEILING_OF_THREE, SECRETS, MINTED_TOKEN, MINTED_ID, DONE_RESULT, makeHarness, dispatchAndWait, laterBy, waitFor, DAYTIME, recordingPacer, PAUSED, API_CREDIT_ONLY, insertOverflowCost, MINT_PATH, DEACTIVATE_DURING_MINT, SELF_DEPLOY_ID, SELF_DEPLOY_SHA, SELF_CREDENTIAL_ID, OLD_RUN_TICKET, selfDeployView, succeededView, recordFor, insertSelfDeployRun, SELF_DEPLOY_OPTIONS, selfHarness, patchOf, blockerOf } from './supervisor-harness.test.js';
import type { FakeOptions, SpawnRecord, Harness } from './supervisor-harness.test.js';

const MINTER_VALUE = SECRETS['keg-minter-token'] ?? '';

test('kevin-requested p1 waits in daytime', async () => {
  const pacerFor = (db: DatabaseSync): Pacer => new Pacer({ db, redactor: new Redactor(), tz: 'America/Toronto', now: () => DAYTIME, probe: undefined, limits: { daytime: 1, sprint: 5 } });
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, now: DAYTIME, pacer: pacerFor });
  recordReadings(h.db, [{ window: 'five_hour', utilization: 0.45, resetsAt: undefined, status: 'allowed', observedAt: DAYTIME.toISOString(), source: 'leon' }]);
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, priority: 1, autonomous: false });
  assert.deepEqual(guard, { ok: false, reason: 'daytime_reserve' });
  assert.equal(h.spawns.length, 0);
  const p0 = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, priority: 0, autonomous: false });
  assert.equal(p0.ok, true);
  await h.sup.whenIdle(p0.runId ?? '');
});

test('usage_delta is NULL when the five-hour window reset during the run', async () => {
  const h = makeHarness({ fixture: 'stream-usage-reset.jsonl', result: DONE_RESULT });
  const runId = await dispatchAndWait(h);
  assert.equal(h.runRow(runId)?.['usage_delta'], null);
});

test('BULLPEN-701: a run records its tools and first-call tokens once, and what its lines lack as unknown', async () => {
  const measured = { tools: ['Bash', 'Read', 'mcp__workbench__get_task'], inputTokens: 3, cacheWriteTokens: 14_031, cacheReadTokens: 0 };
  const unknown = { tools: null, inputTokens: null, cacheWriteTokens: null, cacheReadTokens: null };
  const cases: [string, string[], Record<string, unknown>][] = [
    ['every figure present, after an API error line', ['stream-first-call.jsonl'], measured],
    ['a first call without cache figures', ['stream-first-call-partial.jsonl'], { ...unknown, tools: ['Bash'], inputTokens: 3 }],
    ['no tools and no usage', ['stream-ok.jsonl'], unknown],
    ['no model call at all', ['stream-billing-error.jsonl'], unknown],
    ['no model call until the second attempt', ['stream-billing-error.jsonl', 'stream-first-call.jsonl'], measured],
  ];
  for (const [label, fixtures, expected] of cases) {
    const h = makeHarness(fixtures.length === 1 ? { fixtures, result: DONE_RESULT } : { fixtures });
    const runId = await dispatchAndWait(h);
    assert.ok(h.spawns.length >= fixtures.length, label);
    assert.deepEqual(h.events().filter((event) => event.kind === 'first_call').map((event) => event.payload), [{ runId, ...expected }], label);
  }
});

const OVERFLOW_KEY = SECRETS['anthropic-overflow-key'] ?? '';

const OPENROUTER_KEY = SECRETS['openrouter-overflow-key'] ?? '';

const DAY_MS = 24 * 60 * 60 * 1000;

const BOTH_TIERS: FailoverCaps = { apiCreditMonthlyUsd: 100, openrouterMonthlyUsd: 25 };

const OPENROUTER_ONLY: FailoverCaps = { apiCreditMonthlyUsd: 0, openrouterMonthlyUsd: 25 };

const KEVIN_NAMED = { project: 'overpour', ticket: TICKET_ID, directiveId: 0, priority: 2, autonomous: false, usageOverride: true };

const AUTONOMOUS = { project: 'overpour', ticket: TICKET_ID, directiveId: 0, priority: 2, autonomous: true };

const overflowPayloads = (h: Harness): Record<string, unknown>[] => h.events().filter((e) => e.kind === 'overflow_run').map((e) => e.payload);

function budgetArg(spawn: SpawnRecord | undefined): string | undefined {
  if (spawn === undefined) return undefined;
  const flag = spawn.args.indexOf('--max-budget-usd');
  return flag === -1 ? undefined : spawn.args[flag + 1];
}

const capEvents = (h: Harness): StoredEvent[] => h.events().filter((e) => e.kind === 'error' && e.payload['stage'] === 'overflow_cap');

function claudeCredentials(spawn: SpawnRecord | undefined): Record<string, string> {
  const keys = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'];
  const env = spawn?.env ?? {};
  return Object.fromEntries(keys.filter((key) => env[key] !== undefined).map((key) => [key, env[key] ?? '']));
}

test('BULLPEN-159: the subscription has room → OAuth only, whatever tier is configured', async () => {
  const open = recordingPacer({ allow: true, band: 'daytime' });
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, pacer: () => open.pacer, failoverCaps: BOTH_TIERS });
  const guard = await h.sup.dispatch(KEVIN_NAMED);
  await h.sup.whenIdle(guard.runId ?? '');
  assert.deepEqual(claudeCredentials(h.spawns[0]), { CLAUDE_CODE_OAUTH_TOKEN: SECRETS['claude-oauth-token'] });
  assert.equal(budgetArg(h.spawns[0]), undefined);
  assert.equal(overflowPayloads(h).length, 0);
  assert.equal(h.events().find((e) => e.kind === 'dispatch')?.payload['tier'], 'subscription');
});

test('BULLPEN-159: a usage refusal runs on the API credit for autonomous and Kevin-named starts; other refusals stand', async () => {
  const cases: [PacerDenial, boolean, boolean][] = [
    ['usage_paused', true, true], ['usage_paused', false, true], ['usage_warning', true, true],
    ['daytime_reserve', true, true], ['weekly_reserve', true, true], ['weekly_reserve', false, true],
    ['concurrency', true, false], ['stale_usage', true, false],
  ];
  for (const [reason, autonomous, runs] of cases) {
    const label = `${reason} autonomous=${autonomous}`;
    const refusing = recordingPacer({ allow: false, band: 'daytime', reason, retryAt: undefined });
    const h = makeHarness({ fixture: 'stream-overflow-ok.jsonl', result: DONE_RESULT, pacer: () => refusing.pacer, failoverCaps: BOTH_TIERS, echo: `echo ${OVERFLOW_KEY}` });
    const guard = await h.sup.dispatch(autonomous ? AUTONOMOUS : KEVIN_NAMED);
    if (!runs) {
      assert.deepEqual(guard, { ok: false, reason }, label);
      assert.equal(h.spawns.length, 0, label);
      continue;
    }
    assert.equal(guard.ok, true, label);
    const runId = guard.runId ?? '';
    await h.sup.whenIdle(runId);
    assert.deepEqual(claudeCredentials(h.spawns[0]), { ANTHROPIC_API_KEY: OVERFLOW_KEY }, label);
    assert.equal(budgetArg(h.spawns[0]), '10', label);
    assert.match(h.spawns[0]?.args[1] ?? '', /This attempt may spend at most \$10\.00;/, `${label}: BULLPEN-180, the prompt shows the spend limit`);
    assert.equal(h.events().find((e) => e.kind === 'dispatch')?.payload['tier'], 'anthropic', label);
    assert.deepEqual(overflowPayloads(h), [{ runId, provider: 'anthropic', costUsd: 10, reserved: true }, { runId, provider: 'anthropic', costUsd: 2.5 }], label);
    const raw = JSON.stringify(h.events());
    assert.ok(raw.includes('[redacted]'), `${label}: echo line was not logged`);
    assert.ok(!raw.includes(OVERFLOW_KEY), `${label}: overflow key leaked`);
  }
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilDead(pid: number, timeoutMs: number): Promise<boolean> {
  const stopAt = Date.now() + timeoutMs;
  while (isAlive(pid) && Date.now() < stopAt) await new Promise((resolve) => setTimeout(resolve, 20));
  return !isAlive(pid);
}

test('BULLPEN-344: a cost write that also fails does not replace the start write error', async () => {
  const h = makeHarness({ fixture: 'stream-overflow-ok.jsonl', pacer: () => recordingPacer(PAUSED).pacer, failoverCaps: API_CREDIT_ONLY, delayMs: 20_000, killGraceMs: 200 });
  h.db.exec("CREATE TRIGGER fail_pid BEFORE UPDATE OF pid ON runs WHEN NEW.pid IS NOT NULL BEGIN SELECT RAISE(ABORT, 'start write locked'); END");
  h.db.exec("CREATE TRIGGER fail_cost BEFORE UPDATE OF cost_complete ON runs BEGIN SELECT RAISE(ABORT, 'cost write locked'); END");
  const guard = await h.sup.dispatch(AUTONOMOUS);
  await h.sup.whenIdle(guard.runId ?? '');
  assert.match(String(h.events().find((event) => event.kind === 'blocked')?.payload['reason']), /start write locked/);
});

test('BULLPEN-337: a db write that fails after the coordinator starts still charges the attempt and ends the child', async () => {
  const cases: [string, string][] = [
    ['the pid write', 'UPDATE OF pid ON runs WHEN NEW.pid IS NOT NULL'],
    ['the cost_complete write', 'UPDATE OF cost_complete ON runs WHEN NEW.cost_complete = 0'],
  ];
  for (const [label, when] of cases) {
    const refusing = recordingPacer(PAUSED);
    const h = makeHarness({ fixture: 'stream-overflow-ok.jsonl', pacer: () => refusing.pacer, failoverCaps: API_CREDIT_ONLY, delayMs: 600_000, killGraceMs: 200 });
    h.db.exec(`CREATE TRIGGER fail_write BEFORE ${when} BEGIN SELECT RAISE(ABORT, 'database is locked'); END`);
    const guard = await h.sup.dispatch(AUTONOMOUS);
    const runId = guard.runId ?? '';
    await h.sup.whenIdle(runId);
    const pid = h.spawns[0]?.pid ?? 0;
    const dead = await waitUntilDead(pid, 60_000);
    if (!dead) process.kill(-pid, 'SIGKILL');
    assert.ok(dead, `${label}: the coordinator is still running after its run ended`);
    const charged = Number(overflowPayloads(h).at(-1)?.['costUsd'] ?? 0);
    assert.ok(charged > 0, `${label}: the attempt is charged, got ${charged}`);
    assert.equal(h.spawns.length, 1, `${label}: no second coordinator`);
  }
});

test('BULLPEN-159: the API credit is skipped when its cap is 0, /apicredit is off, its key is missing or the month is spent', async (t) => {
  const now = new Date('2026-12-15T17:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const cases: [string, FakeOptions, (h: Harness) => Promise<void>][] = [
    ['cap 0', { failoverCaps: OPENROUTER_ONLY }, async () => undefined],
    ['/apicredit off', { failoverCaps: API_CREDIT_ONLY }, async (h) => void (await handleOwnerCommand(h.db, new Redactor(), '/apicredit off'))],
    ['key missing', { failoverCaps: API_CREDIT_ONLY, missingSecrets: ['anthropic-overflow-key'] }, async () => undefined],
    ['cap reached', { failoverCaps: API_CREDIT_ONLY }, async (h) => insertOverflowCost(h.db, now, 100)],
  ];
  for (const [label, options, arrange] of cases) {
    const paused = recordingPacer(PAUSED);
    const h = makeHarness({ fixture: 'stream-overflow-ok.jsonl', result: DONE_RESULT, pacer: () => paused.pacer, now, ...options });
    await arrange(h);
    assert.deepEqual(await h.sup.dispatch(AUTONOMOUS), { ok: false, reason: 'usage_paused' }, label);
    assert.deepEqual(await h.sup.dispatch(AUTONOMOUS), { ok: false, reason: 'usage_paused' }, label);
    assert.equal(h.spawns.length, 0, label);
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM runs').get()?.['n'], 0, label);
    assert.equal(capEvents(h).length, label === 'cap reached' ? 1 : 0, label);
  }
});

test('the monthly cap counts only this local month and this provider; one question notice per month (BULLPEN-80)', async (t) => {
  const now = new Date('2026-12-15T17:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const paused = recordingPacer(PAUSED);
  const pending: Promise<unknown>[] = [];
  const sent: string[] = [];
  let notifier: Notifier | undefined;
  const h = makeHarness({
    fixture: 'stream-overflow-ok.jsonl',
    result: DONE_RESULT,
    pacer: () => paused.pacer,
    now,
    failoverCaps: { apiCreditMonthlyUsd: 90, openrouterMonthlyUsd: 0 },
    onOverflowCap: overflowCapHandler(
      (notice) => {
        const sending = notifier?.notify(notice) ?? Promise.reject(new Error('no notifier'));
        pending.push(sending);
        return sending;
      },
      (error) => assert.fail(String(error)),
    ),
  });
  notifier = createNotifier({ db: h.db, redactor: new Redactor(), tz: 'America/Toronto', now: () => now, send: async (text) => void sent.push(text) });
  insertOverflowCost(h.db, now, 60);
  insertOverflowCost(h.db, now, 30);
  insertOverflowCost(h.db, new Date(now.getTime() - 40 * DAY_MS), 500);
  insertOverflowCost(h.db, now, 20, 'openrouter');
  assert.deepEqual(await h.sup.dispatch(AUTONOMOUS), { ok: false, reason: 'usage_paused' });
  assert.deepEqual(await h.sup.dispatch(AUTONOMOUS), { ok: false, reason: 'usage_paused' });
  await Promise.all(pending);
  assert.equal(h.spawns.length, 0);
  const caps = capEvents(h);
  assert.equal(caps.length, 1);
  assert.deepEqual([caps[0]?.payload['provider'], caps[0]?.payload['spentUsd'], caps[0]?.payload['capUsd']], ['anthropic', 90, 90]);
  assert.deepEqual(sent, ["This month's API credit budget is used up ($90 of $90), so work now waits for the subscription limit to reset (or, for a ticket you name, uses OpenRouter). Nothing to do unless you want more: raise BULLPEN_API_CREDIT_MONTHLY_USD."]);
  assert.deepEqual(h.db.prepare('SELECT kind, sent FROM notices').all().map((r) => [r['kind'], r['sent']]), [['question', 1]]);
});

test('in-flight API-credit runs count their reservation toward the cap, P2 and P0 alike, under the overall run ceiling (BULLPEN-259)', async (t) => {
  const now = new Date('2026-12-15T17:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const paused = recordingPacer(PAUSED);
  const h = makeHarness({ fixture: 'stream-overflow-ok.jsonl', result: DONE_RESULT, pacer: () => paused.pacer, now, delayMs: 300, runLimits: CEILING_OF_THREE, failoverCaps: { apiCreditMonthlyUsd: 90, openrouterMonthlyUsd: 0 } });
  insertOverflowCost(h.db, now, 80);
  const both = await Promise.all(['overpour', 'second'].map(async (project, i) => h.sup.dispatch({ project, ticket: `POUR-${i + 1}`, directiveId: 0, priority: 0, autonomous: false })));
  assert.deepEqual(both.map((guard) => guard.ok), [true, false]);
  const [first] = both;
  assert.deepEqual(await h.sup.dispatch({ project: 'second', ticket: 'POUR-2', directiveId: 0, priority: 2, autonomous: true }), { ok: false, reason: 'usage_paused' });
  assert.deepEqual(await h.sup.dispatch({ project: 'second', ticket: 'POUR-2', directiveId: 0, priority: 0, autonomous: false }), { ok: false, reason: 'usage_paused' });
  await h.sup.whenIdle(first?.runId ?? '');
  const third = await h.sup.dispatch({ project: 'second', ticket: 'POUR-2', directiveId: 0, priority: 0, autonomous: false });
  assert.equal(third.ok, true);
  await h.sup.whenIdle(third.runId ?? '');
  assert.equal(budgetArg(h.spawns.at(-1)), '7.5');
});

test('BULLPEN-428: a live run limit applies to the next dispatch, on the API credit too', async () => {
  const now = new Date('2026-12-15T17:00:00Z');
  const h = makeHarness({ fixture: 'stream-overflow-ok.jsonl', result: DONE_RESULT, pacer: () => recordingPacer(PAUSED).pacer, now, delayMs: 300, runLimits: { daytime: 1, sprint: 1 }, failoverCaps: { apiCreditMonthlyUsd: 90, openrouterMonthlyUsd: 0 } });
  const start = (project: string, ticket: string) => h.sup.dispatch({ project, ticket, directiveId: 0, ...QUEUE_DISPATCH });
  const first = await start('overpour', 'POUR-1');
  assert.equal(first.ok, true);
  assert.equal(await h.sup.apiCreditReady(2), false);
  assert.equal((await start('second', 'POUR-2')).ok, false);
  writeLiveOverride(h.db, 'run_limit', { value: 2, setBy: 'kevin', setAt: now });
  assert.equal(await h.sup.apiCreditReady(2), true);
  const second = await start('second', 'POUR-2');
  assert.equal(second.ok, true);
  for (const result of [first, second]) await h.sup.whenIdle(result.runId ?? '');
});

test('BULLPEN-159: OpenRouter only for a Kevin-named start with its switch on and the API credit unavailable', async () => {
  const now = new Date('2026-12-15T17:00:00Z');
  const openrouterEnv = { ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_AUTH_TOKEN: OPENROUTER_KEY, ANTHROPIC_API_KEY: '' };
  const cases: [string, FailoverCaps, Record<string, unknown>, string | undefined, Record<string, string> | undefined][] = [
    ['Kevin-named, API credit off (cap 0)', OPENROUTER_ONLY, KEVIN_NAMED, undefined, openrouterEnv],
    ['Kevin-named, /apicredit off', BOTH_TIERS, KEVIN_NAMED, '/apicredit off', openrouterEnv],
    ['/openrouter off', OPENROUTER_ONLY, KEVIN_NAMED, '/openrouter off', undefined],
    ['autonomous P0', OPENROUTER_ONLY, { ...AUTONOMOUS, priority: 0, usageOverride: true }, undefined, undefined],
    ["Kevin's turn not naming the ticket", OPENROUTER_ONLY, { ...KEVIN_NAMED, usageOverride: false }, undefined, undefined],
    ['API credit available', BOTH_TIERS, KEVIN_NAMED, undefined, { ANTHROPIC_API_KEY: OVERFLOW_KEY }],
  ];
  for (const [label, failoverCaps, request, command, expected] of cases) {
    const paused = recordingPacer(PAUSED);
    const h = makeHarness({ fixture: 'stream-overflow-ok.jsonl', result: DONE_RESULT, pacer: () => paused.pacer, now, failoverCaps, echo: `echo ${OPENROUTER_KEY}` });
    if (command !== undefined) await handleOwnerCommand(h.db, new Redactor(), command);
    const guard = await h.sup.dispatch(request as unknown as Parameters<Supervisor['dispatch']>[0]);
    if (expected === undefined) {
      assert.deepEqual(guard, { ok: false, reason: 'usage_paused' }, label);
      assert.equal(h.spawns.length, 0, label);
      continue;
    }
    await h.sup.whenIdle(guard.runId ?? '');
    assert.deepEqual(claudeCredentials(h.spawns[0]), expected, label);
    if (expected['ANTHROPIC_AUTH_TOKEN'] !== undefined) assert.ok(!JSON.stringify(h.events()).includes(OPENROUTER_KEY), `${label}: OpenRouter key leaked`);
  }
});

test('BULLPEN-159: an OpenRouter run gets min($10, what is left of its month); its spend is its own', async () => {
  const now = new Date('2026-12-15T17:00:00Z');
  const paused = recordingPacer(PAUSED);
  const h = makeHarness({ fixture: 'stream-overflow-ok.jsonl', result: DONE_RESULT, pacer: () => paused.pacer, now, failoverCaps: OPENROUTER_ONLY });
  insertOverflowCost(h.db, now, 20, 'openrouter');
  insertOverflowCost(h.db, now, 50);
  const guard = await h.sup.dispatch(KEVIN_NAMED);
  const runId = guard.runId ?? '';
  await h.sup.whenIdle(runId);
  assert.equal(budgetArg(h.spawns[0]), '5');
  assert.deepEqual(overflowPayloads(h).slice(-2), [{ runId, provider: 'openrouter', costUsd: 5, reserved: true }, { runId, provider: 'openrouter', costUsd: 2.5 }]);
  assert.equal(h.events().find((e) => e.kind === 'dispatch')?.payload['tier'], 'openrouter');
});

test('a self-deploy off-subscription run writes its own credential, never the OAuth token, to the reviewer-auth file', async () => {
  const cases: [FailoverCaps, string][] = [[API_CREDIT_ONLY, `ANTHROPIC_API_KEY=${OVERFLOW_KEY}\n`], [OPENROUTER_ONLY, `ANTHROPIC_AUTH_TOKEN=${OPENROUTER_KEY}\n`]];
  for (const [failoverCaps, expected] of cases) {
    const paused = recordingPacer(PAUSED);
    const h = selfHarness({ fixture: 'stream-overflow-ok.jsonl', result: DONE_RESULT, pacer: () => paused.pacer, failoverCaps });
    const guard = await h.sup.dispatch(KEVIN_NAMED);
    assert.equal(guard.ok, true, expected);
    const runId = guard.runId ?? '';
    await h.sup.whenIdle(runId);
    const files = h.spawns[0]?.runDirFiles ?? {};
    assert.equal(files[join(h.dataDir, 'run', runId, 'reviewer-auth')], expected);
  }
});

test('BULLPEN-159: a billing error closes that tier for the month: no retry, the ticket is released, its switch command reopens it', async () => {
  const now = new Date('2026-12-15T17:00:00Z');
  const paused = recordingPacer(PAUSED);
  const h = makeHarness({ fixture: 'stream-billing-error.jsonl', exit: 1, pacer: () => paused.pacer, now, failoverCaps: BOTH_TIERS });
  const credentialsOfLastSpawn = (): string | undefined => h.spawns.at(-1)?.env['ANTHROPIC_AUTH_TOKEN'] ?? h.spawns.at(-1)?.env['ANTHROPIC_API_KEY'];
  const exhausted = (): unknown[] => h.events().filter((e) => e.kind === 'error' && e.payload['stage'] === 'credit_exhausted').map((e) => e.payload['provider']);
  const guard = await h.sup.dispatch(AUTONOMOUS);
  await h.sup.whenIdle(guard.runId ?? '');
  assert.equal(h.spawns.length, 1, 'never retried on the same key');
  assert.deepEqual(exhausted(), ['anthropic']);
  assert.ok(h.wbCalls.some((c) => c.method === 'release'), 'the ticket goes back to Ready');
  assert.deepEqual(paused.limitHits, [], 'the subscription is not paused for it');
  assert.equal(h.events().filter((e) => e.kind === 'usage_pause').length, 0, 'no usage_pause: it would tighten the stale-usage rule');
  assert.deepEqual(await h.sup.dispatch(AUTONOMOUS), { ok: false, reason: 'usage_paused' });
  const named = await h.sup.dispatch(KEVIN_NAMED);
  await h.sup.whenIdle(named.runId ?? '');
  assert.equal(h.spawns.length, 2);
  assert.equal(credentialsOfLastSpawn(), OPENROUTER_KEY);
  assert.deepEqual(exhausted(), ['anthropic', 'openrouter']);
  assert.deepEqual(await h.sup.dispatch(KEVIN_NAMED), { ok: false, reason: 'usage_paused' });
  await handleOwnerCommand(h.db, new Redactor(), '/apicredit on');
  const reopened = await h.sup.dispatch(AUTONOMOUS);
  await h.sup.whenIdle(reopened.runId ?? '');
  assert.equal(h.spawns.length, 3);
  assert.equal(credentialsOfLastSpawn(), OVERFLOW_KEY);
});

const OPENROUTER_ENV = { ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_AUTH_TOKEN: OPENROUTER_KEY, ANTHROPIC_API_KEY: '' };

async function settleBillingFailure(h: Harness, request: Parameters<Supervisor['dispatch']>[0]): Promise<void> {
  const guard = await h.sup.dispatch(request);
  assert.equal(guard.ok, true);
  await h.sup.whenIdle(guard.runId ?? '');
  for (const run of h.sup.activeRuns()) await h.sup.whenIdle(run.runId);
}

const billingFailure = (failoverCaps: FailoverCaps, extra: Partial<FakeOptions> = {}): Harness =>
  makeHarness({ fixture: 'stream-billing-error.jsonl', exit: 1, pacer: () => recordingPacer(PAUSED).pacer, now: new Date('2026-12-15T17:00:00Z'), failoverCaps, ...extra });

test('BULLPEN-160: a Kevin-named start whose API credit runs out is retried exactly once, on OpenRouter, within its cap', async () => {
  const h = billingFailure(BOTH_TIERS);
  insertOverflowCost(h.db, new Date('2026-12-15T17:00:00Z'), 20, 'openrouter');
  await settleBillingFailure(h, KEVIN_NAMED);
  assert.deepEqual(h.spawns.map(claudeCredentials), [{ ANTHROPIC_API_KEY: OVERFLOW_KEY }, OPENROUTER_ENV]);
  assert.deepEqual(h.spawns.map(budgetArg), ['10', '5']);
  const starts = h.events().filter((e) => e.kind === 'dispatch').map((e) => [e.payload['tier'], e.payload['auto'], e.payload['usageOverride']]);
  assert.deepEqual(starts, [['anthropic', false, true], ['openrouter', false, true]]);
  assert.equal(h.wbCalls.filter((c) => c.method === 'release').length, 2);
});

test('BULLPEN-160: a start Kevin did not name is requeued after the billing error and never reaches OpenRouter', async () => {
  const cases: [string, Parameters<Supervisor['dispatch']>[0]][] = [
    ['autonomous', AUTONOMOUS],
    ['autonomous carrying the override', { ...AUTONOMOUS, usageOverride: true }],
    ['Kevin start without the override', { ...KEVIN_NAMED, usageOverride: false }],
  ];
  for (const [label, request] of cases) {
    const h = billingFailure(BOTH_TIERS);
    await settleBillingFailure(h, request);
    assert.equal(h.spawns.length, 1, label);
    assert.equal(h.wbCalls.filter((c) => c.method === 'release').length, 1, label);
  }
});

test('BULLPEN-160: with OpenRouter ineligible a Kevin-named ticket is only requeued', async () => {
  const cases: [string, FailoverCaps, string | undefined, number, Partial<FakeOptions>][] = [
    ['switched off', BOTH_TIERS, '/openrouter off', 0, {}],
    ['cap reached', BOTH_TIERS, undefined, 25, {}],
    ['cap unset', API_CREDIT_ONLY, undefined, 0, {}],
    ['no key', BOTH_TIERS, undefined, 0, { missingSecrets: ['openrouter-overflow-key'] }],
  ];
  for (const [label, failoverCaps, command, spent, extra] of cases) {
    const h = billingFailure(failoverCaps, extra);
    if (command !== undefined) await handleOwnerCommand(h.db, new Redactor(), command);
    if (spent > 0) insertOverflowCost(h.db, new Date('2026-12-15T17:00:00Z'), spent, 'openrouter');
    await settleBillingFailure(h, KEVIN_NAMED);
    assert.equal(h.spawns.length, 1, label);
    assert.equal(h.wbCalls.filter((c) => c.method === 'release').length, 1, label);
    assert.equal(h.events().filter((e) => e.kind === 'dispatch').length, 1, label);
  }
});

test('BULLPEN-160: the OpenRouter retry is bound to the ticket text the first run claimed, even for a ticket with a human hold', async () => {
  const cases: [string, boolean, number, boolean][] = [['text unchanged', false, 2, false], ['text edited before the retry', true, 1, false], ['BULLPEN-496: an explicit start on an approved text keeps passing the label check', false, 2, true]];
  for (const [label, edited, spawns, explicit] of cases) {
    const ticketFields = { description: 'as Kevin named it' };
    let claims = 0;
    const onClaim = (): void => {
      claims += 1;
      if (claims === 2 && edited) ticketFields.description = 'rewritten afterwards';
    };
    const h = billingFailure(BOTH_TIERS, { ticketFields, onClaim, ticketLabels: ['decision'], claimLabels: ['decision'], claimProjectId: 'bench', overpourWorkbenchProject: 'bench' });
    const approved = ticketFingerprint(await h.sup['deps'].workbench('probe').getTicket(TICKET_ID));
    await settleBillingFailure(h, explicit ? { ...KEVIN_NAMED, kevinStart: true, approvedFingerprint: approved } : KEVIN_NAMED);
    assert.equal(claims, 2, label);
    assert.equal(h.spawns.length, spawns, label);
    const refused = h.events().filter((e) => e.kind === 'refused').map((e) => e.payload['reason']);
    assert.deepEqual(refused, edited ? ['start_text_changed'] : [], label);
    assert.equal(h.wbCalls.filter((c) => c.method === 'release').length, 2, label);
    if (edited) assert.equal(overflowPayloads(h).at(-1)?.['costUsd'], 0, `${label}: a refused retry spends nothing`);
  }
});

function readTicketsAs(h: Harness, status: 'ready' | 'done'): void {
  const deps = h.sup['deps'];
  const workbench = deps.workbench;
  deps.workbench = (agent) => {
    const wb = workbench(agent);
    return { ...wb, getTicket: async (id) => ({ ...(await wb.getTicket(id)), status }) };
  };
}

test('BULLPEN-160: no OpenRouter retry starts once shutdown began or Kevin stopped the run', async () => {
  const cases: [string, 'run end' | 'retry admission', 'close' | 'stop'][] = [
    ['shutdown as the run ends', 'run end', 'close'],
    ['shutdown while the retry is being admitted', 'retry admission', 'close'],
    ['stop as the run ends', 'run end', 'stop'],
    ['stop while the retry is being admitted', 'retry admission', 'stop'],
  ];
  for (const [label, when, action] of cases) {
    let firstRunId = '';
    let stopped: Promise<void> | undefined;
    let acted = false;
    const act = (): void => {
      if (acted) return;
      acted = true;
      if (action === 'close') h.sup.close();
      else stopped = h.sup.stop(firstRunId, 'stop it');
    };
    const h: Harness = billingFailure(BOTH_TIERS, when === 'run end' ? { onRunEnd: (run) => { firstRunId = run.runId; act(); } } : {});
    readTicketsAs(h, 'ready');
    if (when === 'retry admission') {
      const deps = h.sup['deps'];
      const getSecret = deps.getSecret;
      deps.getSecret = (name) => {
        if (name === 'openrouter-overflow-key') act();
        return getSecret(name);
      };
    }
    const guard = await h.sup.dispatch(KEVIN_NAMED);
    firstRunId = guard.runId ?? '';
    await h.sup.whenIdle(firstRunId);
    await stopped;
    assert.equal(acted, true, label);
    assert.equal(h.spawns.length, 1, label);
    assert.equal(h.sup.activeRuns().length, 0, label);
  }
});

test('BULLPEN-160: stopping a run that owes a retry blocks its ticket like any stop, and says so when it cannot', async () => {
  const cases: [string, 'run still ending' | 'run end', string, number[], boolean, string | undefined, 'ready' | 'done'][] = [
    ['stop while the run is still ending', 'run still ending', 'stop it', [], true, undefined, 'ready'],
    ['stop as the run ends', 'run end', 'stop it', [], true, undefined, 'ready'],
    ['the block cannot be written', 'run end', 'stop it', [400], false, 'update failed 400', 'ready'],
    ['the ticket was closed in the gap', 'run end', 'stop it', [], false, 'had already moved on to done', 'done'],
    ['shutdown', 'run end', 'shutdown', [], false, 'no active run', 'ready'],
  ];
  for (const [label, when, reason, updateErrors, blocks, failure, readBack] of cases) {
    let firstRunId = '';
    const writeRefused = updateErrors.length > 0;
    let outcome: Promise<string | undefined> | undefined;
    const act = (): void => {
      outcome ??= h.sup.stop(firstRunId, reason).then(() => undefined, (error: Error) => error.message);
    };
    const h: Harness = billingFailure(BOTH_TIERS, { updateErrors, ...(when === 'run end' ? { onRunEnd: (run) => { firstRunId = run.runId; act(); } } : {}) });
    readTicketsAs(h, readBack);
    if (when === 'run still ending') {
      const supervisor = h.sup;
      const revoke = supervisor['revokeRunCredential'].bind(supervisor);
      supervisor['revokeRunCredential'] = (run) => {
        firstRunId = run.runId;
        act();
        return revoke(run);
      };
    }
    const guard = await h.sup.dispatch(KEVIN_NAMED);
    await h.sup.whenIdle(guard.runId ?? '');
    const message = await outcome;
    if (failure === undefined) assert.equal(message, undefined, label);
    else assert.ok(message?.includes(failure), `${label}: ${message}`);
    assert.equal(h.spawns.length, 1, label);
    const patches = h.wbCalls.filter((c) => c.method === 'updateTicket').map((c) => JSON.stringify(c.args));
    assert.equal(patches.some((patch) => patch.includes('Run stopped: stop it')), blocks || writeRefused, label);
    assert.equal(h.events().some((e) => e.kind === 'run_end' && e.payload['outcome'] === 'stopped'), blocks, label);
    assert.equal(h.runRow(guard.runId ?? '')?.['status'] === 'stopped', blocks, label);
  }
});

test('BULLPEN-159: a rate limit on the API credit requeues the ticket and never pauses the subscription', async () => {
  const paused = recordingPacer(PAUSED);
  const h = makeHarness({ fixture: 'stream-limit-error.jsonl', exit: 1, pacer: () => paused.pacer, failoverCaps: API_CREDIT_ONLY });
  const guard = await h.sup.dispatch(AUTONOMOUS);
  await h.sup.whenIdle(guard.runId ?? '');
  assert.deepEqual(paused.limitHits, []);
  assert.equal(h.events().filter((e) => e.kind === 'usage_pause').length, 0);
  assert.ok(h.wbCalls.some((c) => c.method === 'release'), 'the ticket goes back to Ready');
});

test('an overflow retry gets only what is left of the $10 run budget', async () => {
  const paused = recordingPacer(PAUSED);
  const h = makeHarness({ fixture: 'stream-overflow-error.jsonl', exit: 1, pacer: () => paused.pacer, failoverCaps: API_CREDIT_ONLY });
  const guard = await h.sup.dispatch(AUTONOMOUS);
  const runId = guard.runId ?? '';
  await h.sup.whenIdle(runId);
  assert.deepEqual(h.spawns.map(budgetArg), ['10', '6']);
  assert.deepEqual(overflowPayloads(h), [{ runId, provider: 'anthropic', costUsd: 10, reserved: true }, { runId, provider: 'anthropic', costUsd: 8 }]);
});

test('BULLPEN-172: an overflow attempt with no reported cost is charged its streamed token cost, not its whole $10 grant', async () => {
  const paused = recordingPacer(PAUSED);
  const killed = makeHarness({ fixture: 'stream-overflow-interrupted-usage.jsonl', pacer: () => paused.pacer, failoverCaps: API_CREDIT_ONLY });
  const killedGuard = await killed.sup.dispatch(AUTONOMOUS);
  await killed.sup.whenIdle(killedGuard.runId ?? '');
  const charged = overflowPayloads(killed).at(-1)?.['costUsd'];
  assert.equal(typeof charged === 'number' ? Number(charged.toFixed(4)) : charged, 0.6521);

  const silent = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, pacer: () => paused.pacer, failoverCaps: API_CREDIT_ONLY });
  const silentGuard = await silent.sup.dispatch(AUTONOMOUS);
  await silent.sup.whenIdle(silentGuard.runId ?? '');
  assert.deepEqual(overflowPayloads(silent).at(-1), { runId: silentGuard.runId, provider: 'anthropic', costUsd: NO_USAGE_FLOOR_USD }, 'no usage seen: the small floor');
  const usageRow = (h: Harness): unknown[] => h.db.prepare(`SELECT key, ticket_id, source, run_id, attempt, output_tokens, cache_read_tokens > 0 AS cached,
    round(estimated_cost_usd, 4) AS usd, quality_flags, model_usage IS NOT NULL AS per_model, chosen_model FROM usage_rows`).all().map((row) => Object.values(row));
  const chosen = (h: Harness): unknown => h.db.prepare('SELECT model FROM runs').get()?.['model'];
  assert.equal(typeof chosen(killed), 'string');
  assert.deepEqual(usageRow(killed), [['sess-fixture-172:' + TICKET_ID, TICKET_ID, 'coordinator', killedGuard.runId, 1, null, 1, 0.6521, '["interrupted","output_placeholder"]', 1, chosen(killed)]]);
  assert.deepEqual(usageRow(silent), [['sess-fixture-1:' + TICKET_ID, TICKET_ID, 'coordinator', silentGuard.runId, 1, null, null, null, null, 0, chosen(silent)]]);
});

test('only the first result line of an attempt is charged', async () => {
  const paused = recordingPacer(PAUSED);
  const h = makeHarness({ fixture: 'stream-overflow-two-results.jsonl', result: DONE_RESULT, pacer: () => paused.pacer, failoverCaps: API_CREDIT_ONLY });
  const guard = await h.sup.dispatch(AUTONOMOUS);
  await h.sup.whenIdle(guard.runId ?? '');
  assert.deepEqual(overflowPayloads(h).at(-1), { runId: guard.runId, provider: 'anthropic', costUsd: 1 });
});

test('a throwing memory area check is logged and the run row still ends', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, failKindFor: '/memory/shared' });
  await dispatchAndWait(h);
  assert.equal(h.events().some((e) => e.kind === 'error' && String(e.payload['message']).includes('memory prune failed: kind exploded')), true);
  const row = h.db.prepare('SELECT status FROM runs ORDER BY id DESC LIMIT 1').get();
  assert.notEqual(row?.['status'], 'running');
});

test('missing Keg token refuses the dispatch before any claim, with a refused event', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, missingSecrets: ['keg-token-overpour', 'keg-minter-token'] });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual(guard, { ok: false, reason: 'keg_token_missing' });
  assert.deepEqual(h.wbCalls.map((c) => c.method), ['getTicket'], 'only the human-only label read; never a claim');
  assert.equal(h.spawns.length, 0);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM runs').get()?.['n'], 0);
  const refusal = h.events().find((e) => e.kind === 'refused');
  assert.equal(refusal?.payload['reason'], 'keg_token_missing');
  assert.equal(refusal?.payload['priority'], 2);
  assert.equal(refusal?.payload['auto'], true);
  assert.equal(refusal?.project, 'overpour');
  assert.equal(refusal?.ticket, TICKET_ID);
});

test('a vault outage during the Keg token check refuses, logs an error and never claims', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, failSecret: 'keg-token-overpour' });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual(guard, { ok: false, reason: 'keg_token_unavailable' });
  assert.deepEqual(h.wbCalls.map((c) => c.method), ['getTicket'], 'only the human-only label read; never a claim');
  const failure = h.events().find((e) => e.kind === 'error');
  assert.equal(failure?.payload['stage'], 'keg_token_check');
  assert.equal(h.events().find((e) => e.kind === 'refused')?.payload['reason'], 'keg_token_unavailable');
});

test('an unknown project is still refused by the guard, not by the token check', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, missingSecrets: ['keg-token-overpour'] });
  const guard = await h.sup.dispatch({ project: 'nope', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual(guard, { ok: false, reason: 'unknown_project' });
});

test('no per-service token and no minter token: refused as missing before any claim, nothing minted', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, missingSecrets: ['keg-token-overpour', 'keg-minter-token'] });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual(guard, { ok: false, reason: 'keg_token_missing' });
  assert.deepEqual(h.wbCalls.map((c) => c.method), ['getTicket'], 'only the human-only label read; never a claim');
  assert.equal(h.spawns.length, 0);
  assert.equal(h.mints.length, 0);
  assert.equal(existsSync(join(h.dataDir, 'run')) ? readdirSync(join(h.dataDir, 'run')).length : 0, 0);
  assert.equal(h.events().some((e) => e.kind === 'error'), false);
});

const credentialIdOf = (h: Harness, runId: string): unknown => h.runRow(runId)?.['keg_credential_id'];

test('the minted credential TTL follows the configured run limit, clamped to Keg\'s 10800 s maximum', () => {
  assert.equal(MAX_KEG_CREDENTIAL_TTL_SECONDS, 10_800);
  assert.equal(kegCredentialTtlSeconds(60_000), 960);
  assert.equal(kegCredentialTtlSeconds(300), 901);
  assert.equal(kegCredentialTtlSeconds(10_800_000 - 15 * 60_000), 10_800);
  assert.equal(kegCredentialTtlSeconds(24 * 60 * 60_000), 10_800);
});

test('a run limit whose credential TTL would exceed Keg\'s maximum is refused at construction', () => {
  const atLimit = 10_800_000 - 15 * 60_000;
  assert.doesNotThrow(() => makeHarness({ maxRunMs: atLimit }));
  assert.throws(() => makeHarness({ maxRunMs: atLimit + 1 }), /exceeds Keg's maximum/);
});

test('a guard refusal is decided before minting: nothing is minted or revoked and the ticket is not linked', async () => {
  const h = makeHarness({ ...MINT_PATH });
  const directive = createDirective(h.db, new Redactor(), 'direct', 'paused work');
  h.db.prepare('UPDATE directives SET active = 0 WHERE id = ?').run(directive.id);
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: directive.id, ...QUEUE_DISPATCH });
  assert.deepEqual(guard, { ok: false, reason: 'inactive_directive' });
  assert.equal(h.mints.length, 0);
  assert.equal(h.revokes.length, 0);
  assert.equal(h.wbCalls.length, 0);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM ticket_directive').get()?.['n'], 0);
  assert.equal(h.events().find((e) => e.kind === 'refused')?.payload['reason'], 'inactive_directive');
});

test('a failing credential-id update after revoke is logged as keg_revoke and teardown still completes', async () => {
  const ended: RunSummary[] = [];
  const h = makeHarness({ ...MINT_PATH, fixture: 'stream-ok.jsonl', result: DONE_RESULT, delayMs: 300, onRunEnd: (run) => ended.push(run) });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  const runId = guard.runId ?? '';
  await waitFor(() => h.spawns.length === 1);
  h.db.exec('ALTER TABLE runs DROP COLUMN keg_credential_id');
  await h.sup.whenIdle(runId);
  assert.deepEqual(h.revokes.map((call) => call.id), [MINTED_ID]);
  const failure = h.events().find((e) => e.kind === 'error' && e.payload['stage'] === 'keg_revoke');
  assert.ok(failure);
  assert.match(String(failure.payload['message']), /keg_credential_id/);
  assert.deepEqual(h.sup.activeRuns(), []);
  assert.equal(ended.length, 1);
  assert.equal(ended[0]?.status, 'done');
});

test('supervisor mints only for keg projects', async () => {
  for (const deploy of [{ kind: 'push' }, { kind: 'none' }] as const) {
    const h = makeHarness({ ...MINT_PATH, overpourDeploy: deploy, fixture: 'stream-ok.jsonl', result: DONE_RESULT });
    const runId = await dispatchAndWait(h);
    assert.equal(h.mints.length, 0, deploy.kind);
    assert.equal(h.revokes.length, 0, deploy.kind);
    assert.equal(h.spawns[0]?.kegTokenValue, '', deploy.kind);
    assert.equal(credentialIdOf(h, runId), null);
  }
  const keg = makeHarness({ ...MINT_PATH, fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  await dispatchAndWait(keg);
  assert.equal(keg.mints.length, 1);
});

test('BULLPEN-391: a bullpen run mints no self-deploy credential; other keg services mint one', async () => {
  const bullpenDeploy: ProjectDeploy = { kind: 'keg', kegService: 'bullpen', deployCommand: ['npm', 'run', 'self-deploy'] };
  const self = makeHarness({ missingSecrets: ['keg-token-bullpen'], overpourDeploy: bullpenDeploy, fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  await dispatchAndWait(self);
  assert.equal(self.mints.length, 0, 'a bullpen run mints no self-deploy credential');
  const withStatic = makeHarness({ overpourDeploy: bullpenDeploy, fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  await dispatchAndWait(withStatic);
  assert.equal(withStatic.spawns[0]?.kegTokenValue, '', 'BULLPEN-391 (review): a static keg-token-bullpen never reaches a bullpen run');
  assert.equal(withStatic.mints.length, 0);
  const other = makeHarness({ ...MINT_PATH, fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  await dispatchAndWait(other);
  assert.equal(other.mints.length, 1);
  assert.equal('workbenchTaskId' in (other.mints[0]?.request ?? {}), false);
});

test('the coordinator env carries the ticket title and acceptance for the self-deploy script', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  await dispatchAndWait(h);
  const env = h.spawns[0]?.env ?? {};
  assert.equal(env['BULLPEN_TICKET_TITLE'], 'Add pour timer');
  assert.equal(env['BULLPEN_TICKET_ACCEPTANCE'], 'Counts');
});

test('a push or none project dispatches with no Keg token at all', async () => {
  const h = makeHarness({ overpourDeploy: { kind: 'push' }, fixture: 'stream-ok.jsonl', result: DONE_RESULT, missingSecrets: ['keg-token-overpour', 'keg-minter-token'] });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.equal(guard.ok, true);
});

test('a per-service Keg token wins: nothing is minted or revoked and the minter token is never read', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  const runId = await dispatchAndWait(h);
  assert.equal(h.mints.length, 0);
  assert.equal(h.revokes.length, 0);
  assert.equal(h.spawns[0]?.kegTokenValue, SECRETS['keg-token-overpour']);
  assert.equal(credentialIdOf(h, runId), null);
});

test('the minter path mints for the run: the token file holds the minted token, the minter value appears nowhere', async () => {
  const h = makeHarness({ ...MINT_PATH, fixture: 'stream-ok.jsonl', result: DONE_RESULT, echo: `echo ${MINTED_TOKEN} ${MINTER_VALUE}`, transcripts: true });
  const runId = await dispatchAndWait(h);
  assert.deepEqual(h.mints, [{ request: { service: 'overpour', subject: runId, ttlSeconds: kegCredentialTtlSeconds(60_000) }, minterToken: MINTER_VALUE }]);
  const spawned = h.spawns[0];
  assert.ok(spawned);
  assert.equal(spawned.kegTokenValue, MINTED_TOKEN);
  assert.equal(spawned.runDirFiles[join(h.dataDir, 'run', runId, 'keg-token')], MINTED_TOKEN);
  assert.ok(!JSON.stringify(spawned).includes(MINTER_VALUE), 'minter token in the spawn record (env, args, run dir)');
  for (const value of Object.values(spawned.env)) assert.ok(!value.includes(MINTED_TOKEN), 'minted token in the env');
  const raw = JSON.stringify(h.events());
  assert.ok(raw.includes('[redacted]'), 'echo line was not logged');
  assert.ok(!raw.includes(MINTER_VALUE), 'minter token in events');
  assert.ok(!raw.includes(MINTED_TOKEN), 'minted token in events');
  const transcript = readFileSync(join(h.dataDir, 'transcripts', `${runId}.jsonl`), 'utf8');
  assert.ok(!transcript.includes(MINTER_VALUE) && !transcript.includes(MINTED_TOKEN), 'token in the transcript');
  assert.equal(h.runRow(runId)?.['status'], 'done');
  assert.deepEqual(h.revokes, [{ id: MINTED_ID, minterToken: MINTER_VALUE }]);
  assert.equal(credentialIdOf(h, runId), null);
});

test('the minted credential id is persisted on the run row while the run is live', async () => {
  const h = makeHarness({ ...MINT_PATH, fixture: 'stream-ok.jsonl', delayMs: 10_000 });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  const runId = guard.runId ?? '';
  await waitFor(() => h.spawns.length === 1);
  assert.equal(credentialIdOf(h, runId), MINTED_ID);
  await h.sup.stop(runId, 'Kevin said stop');
});

test('a service that has not opted Bullpen in (or is unregistered/protected) is refused as missing before any claim', async () => {
  const notPermitted = [
    new KegError('not opted in', 403, 'minter_not_permitted'),
    new KegError('protected', 403, 'protected_service'),
    new KegError('unregistered', 404, 'registration_required'),
  ];
  for (const mintError of notPermitted) {
    const h = makeHarness({ ...MINT_PATH, fixture: 'stream-ok.jsonl', result: DONE_RESULT, mintError });
    const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
    assert.deepEqual(guard, { ok: false, reason: 'keg_token_missing' });
    assert.deepEqual(h.wbCalls.map((c) => c.method), ['getTicket'], 'only the human-only label read; never a claim');
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM runs').get()?.['n'], 0);
    assert.equal(h.events().find((e) => e.kind === 'refused')?.payload['reason'], 'keg_token_missing');
    assert.equal(h.events().some((e) => e.kind === 'error'), false);
    assert.equal(h.revokes.length, 0);
  }
});

test('a Keg without the minting endpoint is refused as missing, with a keg_mint error naming it', async () => {
  const h = makeHarness({ ...MINT_PATH, mintError: new KegError('Endpoint not found', 404) });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual(guard, { ok: false, reason: 'keg_token_missing' });
  assert.deepEqual(h.wbCalls.map((c) => c.method), ['getTicket'], 'only the human-only label read; never a claim');
  const failure = h.events().find((e) => e.kind === 'error');
  assert.equal(failure?.payload['stage'], 'keg_mint');
  assert.match(String(failure?.payload['message']), /Endpoint not found/);
});

test('a Keg or vault outage while minting refuses as unavailable with a keg_mint error, never claims', async () => {
  const outages: FakeOptions[] = [
    { mintError: new KegError('keg unreachable: POST /api/minted-credentials: fetch failed', 0) },
    { mintError: new KegError('Authentication required', 401) },
    { mintError: new KegError('Too many live minted credentials', 409, 'minted_credential_limit') },
    { mintError: new Error('boom') },
    { failSecret: 'keg-minter-token' },
  ];
  for (const outage of outages) {
    const h = makeHarness({ ...MINT_PATH, ...outage });
    const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
    assert.deepEqual(guard, { ok: false, reason: 'keg_token_unavailable' });
    assert.deepEqual(h.wbCalls.map((c) => c.method), ['getTicket'], 'only the human-only label read; never a claim');
    assert.equal(h.spawns.length, 0);
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM runs').get()?.['n'], 0);
    assert.equal(h.events().find((e) => e.kind === 'error')?.payload['stage'], 'keg_mint');
    assert.equal(h.events().find((e) => e.kind === 'refused')?.payload['reason'], 'keg_token_unavailable');
    assert.ok(!JSON.stringify(h.events()).includes(MINTER_VALUE));
  }
});

test('minting not configured (no minter client) refuses as missing without reading the minter token', async () => {
  const h = makeHarness({ ...MINT_PATH, noMinter: true });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual(guard, { ok: false, reason: 'keg_token_missing' });
  assert.deepEqual(h.wbCalls.map((c) => c.method), ['getTicket'], 'only the human-only label read; never a claim');
});

test('a per-service read failure never falls through to minting', async () => {
  const h = makeHarness({ failSecret: 'keg-token-overpour' });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual(guard, { ok: false, reason: 'keg_token_unavailable' });
  assert.equal(h.mints.length, 0);
});

async function dispatchUnderFreshDirective(h: Harness): Promise<Awaited<ReturnType<Supervisor['dispatch']>>> {
  const directive = createDirective(h.db, new Redactor(), 'direct', 'ship it');
  return h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: directive.id, ...QUEUE_DISPATCH });
}

test('a guard refusal after minting (state changed during the await) revokes the minted credential and returns the refusal', async () => {
  const h = makeHarness({ ...MINT_PATH, duringMint: DEACTIVATE_DURING_MINT });
  const guard = await dispatchUnderFreshDirective(h);
  assert.deepEqual(guard, { ok: false, reason: 'inactive_directive' });
  assert.equal(h.mints.length, 1);
  assert.deepEqual(h.revokes, [{ id: MINTED_ID, minterToken: MINTER_VALUE }]);
  assert.deepEqual(h.wbCalls.map((c) => c.method), ['getTicket'], 'only the human-only label read; never a claim');
  assert.equal(h.events().some((e) => e.kind === 'error'), false);
});

test('a failed revoke after a guard refusal is logged as keg_revoke and the refusal stands', async () => {
  const h = makeHarness({ ...MINT_PATH, revokeError: new KegError('keg unreachable', 0), duringMint: DEACTIVATE_DURING_MINT });
  const guard = await dispatchUnderFreshDirective(h);
  assert.deepEqual(guard, { ok: false, reason: 'inactive_directive' });
  const failure = h.events().find((e) => e.kind === 'error');
  assert.equal(failure?.payload['stage'], 'keg_revoke');
});

test('every run outcome revokes the minted credential once and clears the persisted id', async () => {
  const cases: Array<{ name: string; options: FakeOptions; status: string; stop?: string }> = [
    { name: 'done', options: { fixture: 'stream-ok.jsonl', result: DONE_RESULT }, status: 'done' },
    { name: 'blocked', options: { fixture: 'stream-error.jsonl', exit: 1 }, status: 'blocked' },
    { name: 'timed out', options: { fixture: 'stream-ok.jsonl', result: DONE_RESULT, delayMs: 10_000, maxRunMs: 300 }, status: 'blocked' },
    { name: 'lost claim', options: { fixture: 'stream-ok.jsonl', result: DONE_RESULT, delayMs: 10_000, heartbeatError: 409, heartbeatMs: 20 }, status: 'lost_claim' },
    { name: 'setup failure', options: { fixture: 'stream-ok.jsonl', result: DONE_RESULT, failToolClone: true }, status: 'blocked' },
    { name: 'claim failed', options: { claimFails: true }, status: 'ended' },
    { name: 'wrong project', options: { fixture: 'stream-ok.jsonl', claimProjectId: 'other' }, status: 'wrong_project' },
    { name: 'shutdown', options: { fixture: 'stream-ok.jsonl', delayMs: 10_000 }, status: 'running', stop: 'shutdown' },
  ];
  for (const { name, options, status, stop } of cases) {
    const h = makeHarness({ ...MINT_PATH, ...options });
    const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
    assert.equal(guard.ok, true, name);
    const runId = guard.runId ?? '';
    if (stop !== undefined) {
      await waitFor(() => h.spawns.length === 1);
      await h.sup.stop(runId, stop);
    }
    await h.sup.whenIdle(runId);
    assert.equal(h.runRow(runId)?.['status'], status, name);
    assert.deepEqual(h.revokes, [{ id: MINTED_ID, minterToken: MINTER_VALUE }], name);
    assert.equal(credentialIdOf(h, runId), null, name);
  }
});

test('a failed revoke at run end is logged as keg_revoke, keeps the id for restart cleanup, and never changes the outcome', async () => {
  const h = makeHarness({ ...MINT_PATH, fixture: 'stream-ok.jsonl', result: DONE_RESULT, revokeError: new KegError('keg unreachable', 0) });
  const runId = await dispatchAndWait(h);
  assert.equal(h.runRow(runId)?.['status'], 'done');
  assert.equal(h.runRow(runId)?.['outcome'], 'done');
  assert.equal(credentialIdOf(h, runId), MINTED_ID);
  const failure = h.events().find((e) => e.kind === 'error' && e.payload['stage'] === 'keg_revoke');
  assert.ok(failure);
  assert.equal(failure.payload['runId'], runId);
});

test('a revoke 404 (already gone) counts as revoked', async () => {
  const h = makeHarness({ ...MINT_PATH, fixture: 'stream-ok.jsonl', result: DONE_RESULT, revokeError: new KegError('Minted credential not found', 404, 'minted_credential_not_found') });
  const runId = await dispatchAndWait(h);
  assert.equal(credentialIdOf(h, runId), null);
  assert.equal(h.events().some((e) => e.kind === 'error'), false);
});

test('a minter token missing at revoke time is logged and the id kept', async () => {
  const h = makeHarness({ ...MINT_PATH, fixture: 'stream-ok.jsonl', result: DONE_RESULT, failSecret: 'keg-minter-token', failSecretAfterReads: 1 });
  const runId = await dispatchAndWait(h);
  assert.equal(h.runRow(runId)?.['status'], 'done');
  assert.equal(h.revokes.length, 0);
  assert.equal(credentialIdOf(h, runId), MINTED_ID);
  assert.ok(h.events().some((e) => e.kind === 'error' && e.payload['stage'] === 'keg_revoke'));
});

function insertRunWithCredential(h: Harness, runId: string, status: string, credentialId: string): void {
  h.db
    .prepare(
      "INSERT INTO runs (id, project, ticket, directive, status, started_at, keg_credential_id) VALUES (?, 'overpour', 'POUR-3', 0, ?, '2026-11-30T00:00:00Z', ?)",
    )
    .run(runId, status, credentialId);
}

test('reconcileOnStartup revokes credentials of orphaned and previously unrevoked runs, then clears their ids', async () => {
  const h = makeHarness({});
  const orphanId = 'a'.repeat(64);
  const leftoverId = 'b'.repeat(64);
  insertRunWithCredential(h, 'orphan-run', 'running', orphanId);
  insertRunWithCredential(h, 'finished-run', 'done', leftoverId);
  await h.sup.reconcileOnStartup();
  assert.deepEqual(h.revokes.map((call) => call.id).sort(), [orphanId, leftoverId]);
  assert.ok(h.revokes.every((call) => call.minterToken === MINTER_VALUE));
  assert.equal(credentialIdOf(h, 'orphan-run'), null);
  assert.equal(credentialIdOf(h, 'finished-run'), null);
  assert.equal(h.runRow('orphan-run')?.['status'], 'interrupted');
});

test('reconcileOnStartup: a revoke 404 clears the id, any other failure is logged and keeps it', async () => {
  const gone = makeHarness({ revokeError: new KegError('Minted credential not found', 404, 'minted_credential_not_found') });
  insertRunWithCredential(gone, 'r1', 'done', 'a'.repeat(64));
  await gone.sup.reconcileOnStartup();
  assert.equal(credentialIdOf(gone, 'r1'), null);

  const down = makeHarness({ revokeError: new KegError('keg unreachable', 0) });
  insertRunWithCredential(down, 'r2', 'done', 'a'.repeat(64));
  await down.sup.reconcileOnStartup();
  assert.equal(credentialIdOf(down, 'r2'), 'a'.repeat(64));
  const failure = down.events().find((e) => e.kind === 'error' && e.payload['stage'] === 'keg_revoke');
  assert.equal(failure?.payload['runId'], 'r2');
});

test('C1: a bullpen coordinator that reports done with made-up evidence and never self-deploys ends blocked', async () => {
  const h = selfHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, selfDeployViews: [] });
  const runId = await dispatchAndWait(h);
  assert.equal(patchOf(h)?.['status'], 'blocked');
  assert.match(String(blockerOf(h)?.['reason']), /no self-deploy recorded/);
  assert.equal(h.runRow(runId)?.['status'], 'blocked');
  assert.deepEqual(h.selfDeployReads, []);
});

test('C1: a bullpen done counts only from Keg: succeeded and passed gives done with Keg\'s release_id', async () => {
  const h = selfHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, selfDeployRecord: recordFor(TICKET_ID), selfDeployViews: [succeededView(TICKET_ID)] });
  const runId = await dispatchAndWait(h);
  assert.deepEqual(h.selfDeployReads, [`${SELF_DEPLOY_ID}:${MINTER_VALUE}`]);
  assert.equal(patchOf(h)?.['status'], 'done');
  assert.ok('blocker' in (patchOf(h) ?? {}), 'the done update names the blocker');
  assert.equal(patchOf(h)?.['blocker'], null, 'a done ticket carries no blocker');
  assert.match(String(patchOf(h)?.['result']), /"release_id":"rel-77"/);
  assert.doesNotMatch(String(patchOf(h)?.['result']), /rel-1"/, 'not the coordinator\'s evidence');
  assert.equal(h.runRow(runId)?.['status'], 'done');
});

test('C1: succeeded without a passed health watch is blocked', async () => {
  const view = selfDeployView('succeeded', { workbench_task_id: TICKET_ID, release_id: 'rel-77', watch_result: 'failed' });
  const h = selfHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, selfDeployRecord: recordFor(TICKET_ID), selfDeployViews: [view] });
  await dispatchAndWait(h);
  assert.equal(patchOf(h)?.['status'], 'blocked');
  assert.match(String(blockerOf(h)?.['reason']), /health watch is failed/);
});

test('I1: an older self-deploy or another commit in the record is rejected', async () => {
  const older = selfDeployView('succeeded', { workbench_task_id: TICKET_ID, release_id: 'rel-1', watch_result: 'passed', created_at: Date.parse('2026-11-01T00:00:00Z') });
  const otherCommit = selfDeployView('succeeded', { workbench_task_id: TICKET_ID, release_id: 'rel-1', watch_result: 'passed', commit_sha: 'a'.repeat(40) });
  for (const [view, reason] of [[older, /created before this run started/], [otherCommit, /not the recorded/]] as const) {
    const h = selfHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, selfDeployRecord: recordFor(TICKET_ID), selfDeployViews: [view] });
    await dispatchAndWait(h);
    assert.equal(patchOf(h)?.['status'], 'blocked');
    assert.match(String(blockerOf(h)?.['reason']), reason);
  }
});

test('exit 3: a blocked run whose self-deploy waits for Kevin is blocked user_input, then finished done after the tap (BULLPEN-222)', async () => {
  const blocked = { status: 'blocked', summary: 'Waiting', evidence: {}, blocker_reason: 'waiting', blocker_cause: 'user_input' };
  const views = [selfDeployView('pending_approval', { workbench_task_id: TICKET_ID }), selfDeployView('pending_approval', { workbench_task_id: TICKET_ID }), succeededView(TICKET_ID)];
  const runReports: AgentRunReport[] = [];
  const options: FakeOptions = { ...SELF_DEPLOY_OPTIONS, onSelfDeployRead: (read) => { if (read === 1) options.now = laterBy(90); }, fixture: 'stream-ok.jsonl', result: blocked, selfDeployRecord: recordFor(TICKET_ID), selfDeployViews: views, runReports };
  const h = makeHarness(options);
  const runId = await dispatchAndWait(h);
  assert.deepEqual([h.sup.activeRuns(), runReports], [[], []]);
  options.now = laterBy(3_600);
  assert.equal(blockerOf(h)?.['cause'], 'user_input');
  assert.equal(blockerOf(h)?.['reason'], `self-deploy waiting for Kevin's approval (keg-stamper): ${SELF_DEPLOY_ID}`);
  assert.equal(h.runRow(runId)?.['status'], 'awaiting_deploy');
  assert.equal(h.runRow(runId)?.['claim_token'], null, 'blocking released the claim');
  await h.sup.recheckSelfDeploys();
  assert.equal(h.wbCalls.filter((c) => c.method === 'updateTicket').length, 1, 'no second block while still pending');
  await h.sup.recheckSelfDeploys();
  const done = h.wbCalls.filter((c) => c.method === 'updateTicket').at(-1);
  const donePatch = done?.args[2] as Record<string, unknown>;
  assert.equal(donePatch['status'], 'done');
  assert.ok('blocker' in donePatch, 'the done update names the blocker');
  assert.equal(donePatch['blocker'], null, 'the approval-wait blocker is cleared on done');
  assert.equal(done?.args[3], undefined, 'a blocked ticket cannot be claimed: no claim token');
  assert.match(String(donePatch['retroactive_reason']), /after Kevin's keg-stamper approval/);
  assert.ok(h.wbCalls.some((c) => c.method === 'getTicketState'), 'the parked ticket was re-read first');
  assert.equal(h.runRow(runId)?.['status'], 'done');
  assert.equal(h.runRow(runId)?.['self_deploy_since'], null, 'the in-progress clock stopped at the park');
  assert.deepEqual(runReports.map((report) => [report.runKey, report.outcome, report.durationSeconds]), [[runId, 'succeeded', 90]]);
});

test('BULLPEN-56: a live run parked for Kevin sends one approval notice at once and one line when Keg resolves it', async () => {
  const plain = { what: 'Pours show a timer', why: 'so baristas can time them' };
  const blocked = { status: 'blocked', summary: 'Waiting', evidence: {}, blocker_reason: 'waiting', blocker_cause: 'user_input', plain };
  const views = [selfDeployView('pending_approval', { workbench_task_id: TICKET_ID }), selfDeployView('pending_approval', { workbench_task_id: TICKET_ID }), succeededView(TICKET_ID)];
  const notices: Notice[] = [];
  const record = { ...recordFor(TICKET_ID), diff: { files: 2, insertions: 30, deletions: 4 } };
  const h = selfHarness({ fixture: 'stream-ok.jsonl', result: blocked, selfDeployRecord: record, selfDeployViews: views, notify: async (notice) => { notices.push(notice); } });
  const runId = await dispatchAndWait(h);
  assert.equal(h.runRow(runId)?.['status'], 'awaiting_deploy');
  assert.deepEqual(notices.map((n) => n.ref), [`selfdeploy:${SELF_DEPLOY_ID}`]);
  assert.match(notices[0]?.text ?? '', /^Bullpen update ready: the ticket titled “Add pour timer”\nNo verified review result is attached\. /);
  assert.match(notices[0]?.text ?? '', /@KegStampBot/);
  await h.sup.recheckSelfDeploys();
  assert.equal(notices.length, 1, 'still pending: no second notice');
  await h.sup.recheckSelfDeploys();
  assert.equal(h.runRow(runId)?.['status'], 'done');
  assert.deepEqual(notices.map((n) => n.ref), [`selfdeploy:${SELF_DEPLOY_ID}`, `selfdeploy:${SELF_DEPLOY_ID}:resolved`]);
  assert.equal(notices[1]?.text, 'Live now: Pours show a timer, so baristas can time them. Nothing for you to do.');
});

test('M-d: a parked ticket someone moved on is not overwritten when Keg decides', async () => {
  const blocked = { status: 'blocked', summary: 'Waiting', evidence: {}, blocker_reason: 'waiting', blocker_cause: 'user_input' };
  const views = [selfDeployView('pending_approval', { workbench_task_id: TICKET_ID }), succeededView(TICKET_ID)];
  const h = selfHarness({ fixture: 'stream-ok.jsonl', result: blocked, selfDeployRecord: recordFor(TICKET_ID), selfDeployViews: views });
  const runId = await dispatchAndWait(h);
  h.ticketStates.set(TICKET_ID, { status: 'ready', blocker: undefined });
  await h.sup.recheckSelfDeploys();
  assert.equal(h.wbCalls.filter((c) => c.method === 'updateTicket').length, 1, 'only the park was written');
  assert.equal(h.runRow(runId)?.['status'], 'ticket_changed');
  assert.ok(h.events().some((e) => e.kind === 'error' && String(e.payload['message']).includes('not overwritten')));
});

test('BULLPEN-732: a parked ticket that could not be read keeps its run, and the next good read writes the outcome', async () => {
  const blocked = { status: 'blocked', summary: 'Waiting', evidence: {}, blocker_reason: 'waiting', blocker_cause: 'user_input' };
  const rejected = selfDeployView('rejected', { workbench_task_id: TICKET_ID });
  const cases = [
    { name: 'went live', view: succeededView(TICKET_ID), failing: 1, restarts: false, status: 'done' },
    { name: 'went live, read fails after the live check', view: succeededView(TICKET_ID), failing: 3, restarts: false, status: 'done' },
    { name: 'rejected', view: rejected, failing: 1, restarts: false, status: 'blocked' },
    { name: 'went live, then a restart', view: succeededView(TICKET_ID), failing: 1, restarts: true, status: 'done' },
  ];
  for (const { name, view, failing, restarts, status } of cases) {
    const notices: Notice[] = [];
    const ended: string[] = [];
    let readsUntilFailure = Infinity;
    const h = selfHarness({
      fixture: 'stream-ok.jsonl', result: blocked, selfDeployRecord: recordFor(TICKET_ID),
      selfDeployViews: [selfDeployView('pending_approval', { workbench_task_id: TICKET_ID }), view],
      notify: async (notice) => { notices.push(notice); },
      onRunEnd: (run) => { ended.push(run.status); },
      onTicketStateRead: () => {
        readsUntilFailure -= 1;
        if (readsUntilFailure === 0) throw new WorkbenchError('workbench unreachable', 0);
        return undefined;
      },
    });
    const runId = await dispatchAndWait(h);
    const before = notices.length;
    readsUntilFailure = failing;
    await h.sup.recheckSelfDeploys();
    assert.equal(h.runRow(runId)?.['status'], 'awaiting_deploy', `${name}: the run is kept`);
    assert.equal(h.wbCalls.filter((c) => c.method === 'updateTicket').length, 1, `${name}: nothing written unread`);
    assert.deepEqual([notices.length, ended], [before, []], `${name}: nobody is told it ended`);
    assert.ok(h.events().some((e) => e.kind === 'error' && String(e.payload['message']).includes('could not re-read the parked ticket')), name);
    if (restarts) await h.sup.stopBackgroundChecks();
    const next = restarts ? h.restart() : h.sup;
    if (restarts) await next.reconcileOnStartup();
    await next.recheckSelfDeploys();
    const last = h.wbCalls.filter((c) => c.method === 'updateTicket').at(-1)?.args[2] as Record<string, unknown>;
    assert.equal(last['status'], status, `${name}: the outcome is written`);
    assert.equal(h.runRow(runId)?.['status'], status, name);
    assert.deepEqual([notices.length, ended], [before + 1, [status]], `${name}: told once`);
  }
});

test('BULLPEN-732: a parked ticket Workbench no longer has ends its run', async () => {
  const blocked = { status: 'blocked', summary: 'Waiting', evidence: {}, blocker_reason: 'waiting', blocker_cause: 'user_input' };
  let isGone = false;
  const h = selfHarness({
    fixture: 'stream-ok.jsonl', result: blocked, selfDeployRecord: recordFor(TICKET_ID),
    selfDeployViews: [selfDeployView('pending_approval', { workbench_task_id: TICKET_ID }), succeededView(TICKET_ID)],
    onTicketStateRead: () => {
      if (isGone) throw new WorkbenchError('no such task', 404);
      return undefined;
    },
  });
  const runId = await dispatchAndWait(h);
  isGone = true;
  await h.sup.recheckSelfDeploys();
  assert.equal(h.runRow(runId)?.['status'], 'ticket_changed');
  assert.equal(h.wbCalls.filter((c) => c.method === 'updateTicket').length, 1, 'only the park was written');
});

test('BULLPEN-711: a parked ticket that waits on Kevin says why the approval wait ended', async () => {
  const blocked = { status: 'blocked', summary: 'Waiting', evidence: {}, blocker_reason: 'waiting', blocker_cause: 'user_input' };
  const reason = `self-deploy waiting for Kevin's approval (keg-stamper): ${SELF_DEPLOY_ID}`;
  const rejected = selfDeployView('rejected', { workbench_task_id: TICKET_ID });
  const over = (ending: string): Record<string, unknown> => ({ withdrawn: `The wait for approval of self-deploy ${SELF_DEPLOY_ID} is over: ${ending}.` });
  for (const [owner, view, status, ending] of [['user', succeededView(TICKET_ID), 'done', 'it went live'], ['user', rejected, 'blocked', undefined], ['agent', succeededView(TICKET_ID), 'done', undefined]] as const) {
    const views = [selfDeployView('pending_approval', { workbench_task_id: TICKET_ID }), view];
    const h = selfHarness({ fixture: 'stream-ok.jsonl', result: blocked, selfDeployRecord: recordFor(TICKET_ID), selfDeployViews: views });
    await dispatchAndWait(h);
    h.ticketStates.set(TICKET_ID, { status: 'blocked', blocker: { cause: 'user_input', reason, resolutionOwner: owner } });
    await h.sup.recheckSelfDeploys();
    const last = h.wbCalls.filter((c) => c.method === 'updateTicket').at(-1)?.args[2] as Record<string, unknown>;
    assert.equal(last['status'], status);
    const blockedReason = (last['blocker'] as Record<string, unknown> | null)?.['reason'];
    const expected = owner === 'agent' ? undefined : over(ending ?? String(blockedReason));
    assert.deepEqual(last['off_kevin_list'], expected, `${owner}, ${status}`);
  }
});

test('M-c: a failed park keeps the claim alive and parks on the next check', async () => {
  const views = [selfDeployView('pending_approval')];
  const h = selfHarness({ selfDeployViews: views, updateErrors: [400] });
  insertSelfDeployRun(h, true);
  await h.sup.reconcileOnStartup();
  await h.sup.recheckSelfDeploys();
  assert.ok(h.wbCalls.some((c) => c.method === 'heartbeat'), 'claim renewed after the failed park');
  assert.equal(h.runRow('old-run')?.['self_deploy_parked_at'], null);
  await h.sup.recheckSelfDeploys();
  assert.equal(blockerOf(h)?.['cause'], 'user_input');
  assert.notEqual(h.runRow('old-run')?.['self_deploy_parked_at'], null);
});

test('M-a: a self-deploy still waiting for approval 7 days after the park is blocked', async () => {
  const h = selfHarness({ selfDeployViews: [selfDeployView('pending_approval')] });
  insertSelfDeployRun(h, true);
  await h.sup.reconcileOnStartup();
  await h.sup.recheckSelfDeploys();
  h.db.prepare("UPDATE runs SET self_deploy_parked_at = '2026-11-24T11:00:00Z' WHERE id = 'old-run'").run();
  await h.sup.recheckSelfDeploys();
  assert.equal(h.runRow('old-run')?.['status'], 'blocked');
  const last = h.wbCalls.filter((c) => c.method === 'updateTicket').at(-1)?.args[2] as Record<string, unknown>;
  assert.equal((last['blocker'] as Record<string, unknown>)['reason'], 'self-deploy approval not given in 7 days');
});

test('a bullpen blocked result with a self-deploy Keg already finished stays the coordinator\'s blocked', async () => {
  const blocked = { status: 'blocked', summary: 'Stuck', evidence: {}, blocker_reason: 'self-deploy rejected' };
  const h = selfHarness({ fixture: 'stream-ok.jsonl', result: blocked, selfDeployRecord: recordFor(TICKET_ID), selfDeployViews: [selfDeployView('rejected', { workbench_task_id: TICKET_ID })] });
  const runId = await dispatchAndWait(h);
  assert.equal(blockerOf(h)?.['reason'], 'self-deploy rejected');
  assert.equal(h.runRow(runId)?.['status'], 'blocked');
});

test('I4: startup only marks the row awaiting (no Keg call); the checks after start finish it', async () => {
  const h = selfHarness({ selfDeployViews: [succeededView(OLD_RUN_TICKET)] });
  const worktree = insertSelfDeployRun(h, true);
  await h.sup.reconcileOnStartup();
  assert.deepEqual(h.selfDeployReads, [], 'no Keg call during startup');
  assert.equal(h.runRow('old-run')?.['status'], 'awaiting_deploy');
  assert.equal(h.runRow('old-run')?.['self_deploy_commit'], SELF_DEPLOY_SHA);
  assert.equal(existsSync(join(h.dataDir, 'run', 'old-run')), false, 'run dir and keg-token removed');
  assert.deepEqual(h.revokes.map((call) => call.id), [SELF_CREDENTIAL_ID], 'credential revoked at adoption');
  assert.equal(h.wbCalls.some((c) => c.method === 'release'), false, 'not released as interrupted');
  h.sup.startBackgroundChecks();
  await waitFor(() => h.runRow('old-run')?.['status'] === 'done');
  await h.sup.stopBackgroundChecks();
  assert.match(String(patchOf(h)?.['result']), /"release_id":"rel-77"/);
  assert.equal(existsSync(worktree), false);
});

test('after a restart: pending_approval blocks user_input; watching is kept with its claim renewed', async () => {
  const pending = selfHarness({ selfDeployViews: [selfDeployView('pending_approval')] });
  insertSelfDeployRun(pending, true);
  await pending.sup.reconcileOnStartup();
  await pending.sup.recheckSelfDeploys();
  assert.equal(blockerOf(pending)?.['cause'], 'user_input');
  assert.equal(pending.runRow('old-run')?.['status'], 'awaiting_deploy');
  const watching = selfHarness({ selfDeployViews: [selfDeployView('watching')] });
  insertSelfDeployRun(watching, true);
  await watching.sup.reconcileOnStartup();
  await watching.sup.recheckSelfDeploys();
  assert.equal(watching.runRow('old-run')?.['status'], 'awaiting_deploy');
  assert.equal(patchOf(watching), undefined);
  assert.ok(watching.wbCalls.some((c) => c.method === 'heartbeat'), 'claim renewed');
});

test('BULLPEN-276: renewing a waiting self-deploy claim ends the run only when the lease is lost', async () => {
  for (const [heartbeatError, status] of [[409, 'lost_claim'], [503, 'awaiting_deploy']] as const) {
    const h = selfHarness({ selfDeployViews: [selfDeployView('watching')], heartbeatError });
    insertSelfDeployRun(h, true);
    await h.sup.reconcileOnStartup();
    await h.sup.recheckSelfDeploys();
    assert.equal(h.runRow('old-run')?.['status'], status, String(heartbeatError));
    assert.equal(h.events().some((e) => String(e.payload['message']).startsWith('heartbeat failed')), heartbeatError === 503, String(heartbeatError));
    assert.equal(patchOf(h), undefined, String(heartbeatError));
  }
});

test('BULLPEN-697: a spend limit refusal closes the API credit until the 1st without pausing the subscription; /apicredit on reopens it', async () => {
  const now = new Date('2026-12-28T17:00:00Z');
  const paused = recordingPacer(PAUSED);
  const h = makeHarness({ fixture: 'stream-spend-limit.jsonl', exit: 1, pacer: () => paused.pacer, now, failoverCaps: API_CREDIT_ONLY });
  const guard = await h.sup.dispatch(AUTONOMOUS);
  await h.sup.whenIdle(guard.runId ?? '');
  assert.equal(h.runRow(guard.runId ?? '')?.['status'], 'released');
  assert.deepEqual(paused.limitHits, []);
  assert.equal(h.events().filter((e) => e.kind === 'error' && e.payload['stage'] === 'spend_limit').length, 1);
  now.setTime(Date.parse('2026-12-31T23:59:00Z'));
  assert.deepEqual(await h.sup.dispatch(AUTONOMOUS), { ok: false, reason: 'usage_paused' });
  now.setTime(Date.parse('2027-01-01T00:00:00Z'));
  assert.equal(await h.sup.apiCreditReady(2), true);
  now.setTime(Date.parse('2026-12-28T17:00:00Z'));
  await handleOwnerCommand(h.db, new Redactor(), '/apicredit on');
  assert.equal(await h.sup.apiCreditReady(2), true);
});

test('BULLPEN-697: ticket runs stop at the amount minus the reserve while the release reviewer may use the rest', async () => {
  const now = new Date('2026-12-28T17:00:00Z');
  const paused = recordingPacer(PAUSED);
  const h = makeHarness({ fixture: 'stream-overflow-ok.jsonl', pacer: () => paused.pacer, now, failoverCaps: { ...API_CREDIT_ONLY, apiCreditMonthlyUsd: 100, apiCreditReserveUsd: 40 } });
  insertOverflowCost(h.db, now, 61);
  assert.deepEqual(await h.sup.dispatch(AUTONOMOUS), { ok: false, reason: 'usage_paused' });
  assert.deepEqual(await h.sup.autonomousClaudeAuth(1), { kind: 'api_key', key: OVERFLOW_KEY, budgetUsd: 10 });
});

test('BULLPEN-697: ticket runs and the release reviewer use the API credit only once the subscription limit is really reached', async () => {
  const now = new Date('2026-12-28T17:00:00Z');
  const resetsAt = now.getTime() / 1000 + 5 * 24 * 60 * 60;
  const cases: [string, 'five_hour' | 'seven_day', number, 'allowed' | 'allowed_warning' | 'rejected', boolean][] = [
    ['five-hour warning', 'five_hour', 0.9, 'allowed_warning', false],
    ['daytime reserve', 'five_hour', 0.6, 'allowed', false],
    ['week below 98%', 'seven_day', 0.97, 'allowed', false],
    ['week at 98%', 'seven_day', 0.98, 'allowed', true],
    ['rejected', 'five_hour', 1, 'rejected', true],
  ];
  for (const [name, window, utilization, status, spends] of cases) {
    const pacerFor = (db: DatabaseSync): Pacer => new Pacer({ db, redactor: new Redactor(), tz: 'America/Toronto', now: () => now, probe: undefined, limits: { daytime: 3, sprint: 3 } });
    const h = makeHarness({ fixture: 'stream-overflow-ok.jsonl', result: DONE_RESULT, now, pacer: pacerFor, failoverCaps: API_CREDIT_ONLY });
    new Pacer({ db: h.db, redactor: new Redactor(), tz: 'America/Toronto', now: () => now, probe: undefined }).observe([{ window, utilization, resetsAt, status, observedAt: now.toISOString(), source: 'leon' }]);
    assert.equal(await h.sup.apiCreditReady(2), spends, name);
    assert.equal((await h.sup.autonomousClaudeAuth(1, { skipWeeklyPace: true }))?.kind === 'api_key', spends, name);
    const guard = await h.sup.dispatch(AUTONOMOUS);
    assert.equal(guard.ok, spends, name);
    if (guard.runId !== undefined) await h.sup.whenIdle(guard.runId);
  }
});

test('BULLPEN-704: a dispatch that asks for no usage reading takes none; any other one still does', async () => {
  const cases: Array<[skip: boolean, probes: number]> = [[true, 0], [false, 1]];
  for (const [skip, expected] of cases) {
    let probes = 0;
    const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, now: DAYTIME, pacer: (db) => new Pacer({ db, redactor: new Redactor(), tz: 'America/Toronto', now: () => DAYTIME, probe: async () => { probes += 1; return undefined; } }) });
    await h.sup.dispatch({ ...AUTONOMOUS, priority: 0, ...(skip ? { skipUsageProbe: true as const } : {}) });
    assert.equal(probes, expected, `skip: ${skip}`);
    await waitFor(() => h.sup.activeRuns().length === 0);
  }
});
