/**
 * BULLPEN-161: one `model_call` event per finished SDK query of the short, one-off workloads (Tess's triage, the
 * self-audit, the blog drafter, the live check, the message router, the shadow judge) and of Leon's own turns, so the
 * proposal to move some of them to the API credit (docs/api-credit-routing.md) is measured, not guessed.
 *
 * Only numbers are logged (tokens, list-price dollars, time); never a prompt or a reply. `cost_usd` is the result
 * line's `total_cost_usd`: the SDK prices every query at API list prices, also on the subscription, so it is what
 * the same call would have cost on the API credit. A result whose own cost is unknown (a resumed Leon session without
 * a starting point, src/usage/turn-cost.ts) is not logged: a zero would pull the averages down.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { QueryFn } from '../leon/agent.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { usageRowKey } from './usage-rows.js';
import type { UsageRowSink } from './usage-rows.js';

export type ModelWorkload = 'triage' | 'audit' | 'blog' | 'live_check' | 'router' | 'shadow_judge' | 'leon_chat';

const ACTOR = 'bullpen';
const DAY_MS = 86_400_000;
const DAYS_PER_MONTH = 30;

interface ModelCallPayload {
  workload: ModelWorkload;
  /** Every model the query used (an advisor shows up as a second model). */
  models: string[];
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  ms: number;
  ok: boolean;
}

function finite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** The `model_call` payload of one result message; undefined for any other message and for a result of unknown cost. */
function modelCallOf(workload: ModelWorkload, message: SDKMessage, ms: number): ModelCallPayload | undefined {
  if (message.type !== 'result' || message.total_cost_usd === undefined) return undefined;
  const totals = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
  for (const usage of Object.values(message.modelUsage ?? {})) {
    totals.input_tokens += finite(usage.inputTokens);
    totals.output_tokens += finite(usage.outputTokens);
    totals.cache_read_tokens += finite(usage.cacheReadInputTokens);
    totals.cache_write_tokens += finite(usage.cacheCreationInputTokens);
  }
  return {
    workload, models: Object.keys(message.modelUsage ?? {}), ...totals,
    cost_usd: finite(message.total_cost_usd), ms, ok: message.subtype === 'success' && !message.is_error,
  };
}

function logModelCall(db: DatabaseSync, redactor: Redactor, call: ModelCallPayload | undefined): void {
  if (call === undefined) return;
  try {
    appendEvent(db, redactor, { actor: ACTOR, kind: 'model_call', payload: { ...call } });
  } catch {
    // A full or locked database must not fail the caller's query: the meter is for the report only.
  }
}

/**
 * BULLPEN-219: the result's usage row, filed under no ticket (Workbench's unattributed bucket). Leon's session is
 * resumed turn after turn, so the turn's result id joins the key: each turn is its own row, a repeat of it is not.
 */
function recordUnattributed(usageRows: UsageRowSink | undefined, message: SDKMessage, call: ModelCallPayload | undefined, now: number): void {
  if (usageRows === undefined || call === undefined || message.type !== 'result') return;
  usageRows.record({
    key: usageRowKey(message.session_id, null, message.uuid),
    sessionId: message.session_id,
    ticketId: null,
    source: call.workload,
    model: call.models.join(','),
    inputTokens: call.input_tokens,
    outputTokens: call.output_tokens,
    cacheReadTokens: call.cache_read_tokens,
    cacheWriteTokens: call.cache_write_tokens,
    estimatedCostUsd: call.cost_usd,
    recordedAt: new Date(now).toISOString(),
  });
}

/**
 * `query` that also logs one `model_call` event for each result line it yields, and stores its usage row when given
 * `usageRows`. Logging never breaks the query.
 */
export function meteredQuery(query: QueryFn, db: DatabaseSync, redactor: Redactor, workload: ModelWorkload, usageRows?: UsageRowSink, now: () => number = Date.now): QueryFn {
  return (params) => (async function* () {
    const started = now();
    for await (const message of query(params)) {
      const call = modelCallOf(workload, message, now() - started);
      logModelCall(db, redactor, call);
      recordUnattributed(usageRows, message, call, now());
      yield message;
    }
  })();
}

interface WorkloadUsage {
  workload: string;
  calls: number;
  callsPerDay: number;
  /** Median and 90th-percentile tokens read per call (input plus cache reads and writes) and written. */
  inputTokens: { p50: number; p90: number };
  outputTokens: { p50: number; p90: number };
  costPerCallUsd: number;
  /** List-price dollars a 30-day month of this volume would take from the API credit. */
  monthlyUsd: number;
  p90Ms: number;
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
}

function spread(values: number[]): { p50: number; p90: number } {
  return { p50: percentile(values, 0.5), p90: percentile(values, 0.9) };
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/** Per-workload volumes and list-price cost of the `model_call` events of the last `days` days, costliest first. */
export function modelCallReport(db: DatabaseSync, now: Date, days: number): WorkloadUsage[] {
  const since = new Date(now.getTime() - days * DAY_MS).toISOString();
  const rows = db.prepare("SELECT payload FROM events WHERE kind = 'model_call' AND ts >= ?").all(since);
  const byWorkload = new Map<string, ModelCallPayload[]>();
  for (const row of rows) {
    const call = JSON.parse(String(row['payload'])) as ModelCallPayload;
    byWorkload.set(call.workload, [...(byWorkload.get(call.workload) ?? []), call]);
  }
  return [...byWorkload.entries()].map(([workload, calls]) => {
    const cost = calls.reduce((sum, call) => sum + call.cost_usd, 0);
    return {
      workload,
      calls: calls.length,
      callsPerDay: round2(calls.length / days),
      inputTokens: spread(calls.map((call) => call.input_tokens + call.cache_read_tokens + call.cache_write_tokens)),
      outputTokens: spread(calls.map((call) => call.output_tokens)),
      costPerCallUsd: Math.round((cost / calls.length) * 10_000) / 10_000,
      monthlyUsd: round2((cost / days) * DAYS_PER_MONTH),
      p90Ms: percentile(calls.map((call) => call.ms), 0.9),
    };
  }).sort((a, b) => b.monthlyUsd - a.monthlyUsd);
}
