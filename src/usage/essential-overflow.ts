import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { parseStreamLine } from '../coordinator/stream.js';
import type { QueryFn } from '../leon/agent.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { isSubscriptionUsageRefusal, tierVerdict } from './failover.js';
import type { FailoverCaps } from './failover.js';
import { failedOnLimit } from './limit-failure.js';
import type { ModelWorkload } from './model-calls.js';
import { markOverflowRefusal } from './overflow-refusal.js';
import type { OverflowRefusal } from './overflow-refusal.js';
import type { PacerDecision } from './pacer.js';
import { AttemptUsageMeter } from './token-cost.js';

const ESSENTIAL_CALL_BUDGET_USD = 5;
const ACTOR = 'bullpen';
const SUBSCRIPTION_TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';

type QueryParams = Parameters<QueryFn>[0];

export interface EssentialOverflowDeps {
  db: DatabaseSync;
  redactor: Redactor;
  caps: FailoverCaps;
  tz: string;
  now: () => Date;
  getKey: () => Promise<string | undefined>;
}

export interface EssentialOverflow {
  wrap(query: QueryFn, workload: ModelWorkload): QueryFn;
  admits(decision: PacerDecision, limitRejected: boolean): boolean;
}

interface Attempt {
  rejected: boolean;
  onOverage: boolean;
  calledTools: boolean;
  held: SDKMessage[];
  thrown: { error: unknown } | undefined;
}

interface KeyCall {
  params: QueryParams;
  key: string;
  budgetUsd: number;
  workload: ModelWorkload;
  runId: string;
}

interface KeyCallRecord {
  meter: AttemptUsageMeter;
  reportedUsd: number | undefined;
  refusal: OverflowRefusal | undefined;
}

function isFailedResult(message: SDKMessage): boolean {
  return message.type === 'result' && (message.subtype !== 'success' || message.is_error);
}

function isHeldBack(message: SDKMessage): boolean {
  if (message.type === 'assistant') return message.error !== undefined;
  return isFailedResult(message);
}

function passedOn(message: SDKMessage, held: SDKMessage[]): SDKMessage[] {
  if (!isHeldBack(message)) return [message];
  held.push(message);
  return [];
}

function callsTool(message: SDKMessage): boolean {
  return message.type === 'assistant' && message.message.content.some((block) => block.type === 'tool_use');
}

function watch(attempt: Attempt, message: SDKMessage): void {
  const limit = parseStreamLine(JSON.stringify(message)).rateLimit;
  attempt.rejected ||= limit?.status === 'rejected';
  attempt.onOverage ||= message.type === 'rate_limit_event' && message.rate_limit_info.isUsingOverage === true;
  attempt.calledTools ||= callsTool(message);
}

async function* subscriptionAttempt(query: QueryFn, params: QueryParams, attempt: Attempt): AsyncGenerator<SDKMessage> {
  try {
    for await (const message of query(params)) {
      watch(attempt, message);
      yield* passedOn(message, attempt.held);
    }
  } catch (error) {
    attempt.thrown = { error };
  }
}

function mayRetry(attempt: Attempt, params: QueryParams): boolean {
  if (!attempt.rejected || attempt.onOverage || attempt.calledTools) return false;
  if (params.options?.abortController?.signal.aborted === true) return false;
  return failedOnLimit(attempt.held, attempt.thrown);
}

function* replay(attempt: Attempt): Generator<SDKMessage> {
  yield* attempt.held;
  if (attempt.thrown !== undefined) throw attempt.thrown.error;
}

function keyParams({ params, key, budgetUsd }: KeyCall): QueryParams {
  const kept = Object.entries(params.options?.env ?? {}).filter(([name]) => name !== SUBSCRIPTION_TOKEN_ENV);
  return { ...params, options: { ...params.options, env: { ...Object.fromEntries(kept), ANTHROPIC_API_KEY: key }, maxBudgetUsd: budgetUsd } };
}

function refusalIn(message: SDKMessage): OverflowRefusal | undefined {
  const parsed = parseStreamLine(JSON.stringify(message));
  if (parsed.spendLimitError === true) return 'spend_limit';
  return parsed.billingError === true ? 'credit_exhausted' : undefined;
}

function recordMessage(record: KeyCallRecord, message: SDKMessage): void {
  const usage = parseStreamLine(JSON.stringify(message)).assistantUsage;
  if (usage !== undefined) record.meter.observe(usage);
  record.refusal ??= refusalIn(message);
  if (message.type === 'result') record.reportedUsd = message.total_cost_usd;
}

export function createEssentialOverflow(deps: EssentialOverflowDeps): EssentialOverflow {
  const turnsOnKey = new WeakSet<AbortController>();
  const verdict = (): ReturnType<typeof tierVerdict> =>
    tierVerdict({ db: deps.db, caps: deps.caps, provider: 'anthropic', purpose: 'essential', now: deps.now(), tz: deps.tz });

  function charge(runId: string, workload: ModelWorkload, costUsd: number, reserved: boolean): void {
    const payload = { runId, provider: 'anthropic', costUsd, workload, ...(reserved ? { reserved } : {}) };
    appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'overflow_run', payload });
  }

  function mark(refusal: OverflowRefusal, workload: ModelWorkload): void {
    const record = { db: deps.db, caps: deps.caps, tz: deps.tz, now: deps.now(), provider: 'anthropic' as const };
    if (!markOverflowRefusal(record, refusal)) return;
    appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', payload: { stage: refusal, provider: 'anthropic', workload } });
  }

  async function keyCall(params: QueryParams, workload: ModelWorkload): Promise<KeyCall | undefined> {
    if (typeof params.prompt !== 'string' || params.options?.env?.[SUBSCRIPTION_TOKEN_ENV] === undefined) return undefined;
    const key = await deps.getKey();
    if (key === undefined) return undefined;
    deps.redactor.register(key);
    const open = verdict();
    const turn = params.options?.abortController;
    if (!open.open || (turn !== undefined && turnsOnKey.has(turn))) return undefined;
    if (turn !== undefined) turnsOnKey.add(turn);
    const call = { params, key, workload, runId: `essential:${randomUUID()}`, budgetUsd: Math.min(ESSENTIAL_CALL_BUDGET_USD, open.budgetUsd) };
    charge(call.runId, workload, call.budgetUsd, true);
    return call;
  }

  async function* onKey(query: QueryFn, call: KeyCall, subscription: Attempt): AsyncGenerator<SDKMessage> {
    const record: KeyCallRecord = { meter: new AttemptUsageMeter(), reportedUsd: undefined, refusal: undefined };
    const held: SDKMessage[] = [];
    try {
      for await (const message of query(keyParams(call))) {
        recordMessage(record, message);
        yield* passedOn(message, held).filter((shown) => shown.type !== 'rate_limit_event');
      }
    } catch (error) {
      if (record.refusal === undefined) throw error;
    } finally {
      charge(call.runId, call.workload, record.reportedUsd ?? record.meter.estimateUsd() ?? call.budgetUsd, false);
      if (record.refusal !== undefined) mark(record.refusal, call.workload);
    }
    if (record.refusal === undefined) yield* held;
    else yield* replay(subscription);
  }

  return {
    wrap: (query, workload) => (params) => (async function* () {
      const attempt: Attempt = { rejected: false, onOverage: false, calledTools: false, held: [], thrown: undefined };
      yield* subscriptionAttempt(query, params, attempt);
      const call = mayRetry(attempt, params) ? await keyCall(params, workload) : undefined;
      if (call === undefined) yield* replay(attempt);
      else yield* onKey(query, call, attempt);
    })(),
    admits: (decision, limitRejected) =>
      decision.allow || (isSubscriptionUsageRefusal(decision.reason) && limitRejected && verdict().open),
  };
}
