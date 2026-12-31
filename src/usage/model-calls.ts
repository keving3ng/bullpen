import type { HeartbeatChange } from '../scheduler/heartbeat.js';
import type { DatabaseSync } from 'node:sqlite';
import type { SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type { QueryFn } from '../leon/agent.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { unknownUsage, usageRowKey } from './usage-rows.js';
import type { ModelTokens, UsageRowSink } from './usage-rows.js';

export type ModelWorkload = 'triage' | 'audit' | 'blog' | 'live_check' | 'router' | 'shadow_judge' | 'leon_chat' | 'start_check' | 'question_check' | 'close_judge' | 'usage_probe';

const ACTOR = 'bullpen';
const DAY_MS = 86_400_000;
const DAYS_PER_MONTH = 30;

interface ModelCallPayload {
  workload: ModelWorkload;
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
  } catch {}
}

function modelTokensOf(message: SDKResultMessage): Record<string, ModelTokens> | null {
  const detail: Record<string, ModelTokens> = {};
  for (const [model, usage] of Object.entries(message.modelUsage ?? {})) {
    detail[model] = {
      inputTokens: finite(usage.inputTokens), outputTokens: finite(usage.outputTokens),
      cacheReadTokens: finite(usage.cacheReadInputTokens), cacheWriteTokens: finite(usage.cacheCreationInputTokens),
    };
  }
  return Object.keys(detail).length === 0 ? null : detail;
}

function recordUnattributed(usageRows: UsageRowSink, workload: ModelWorkload, message: SDKResultMessage, call: ModelCallPayload | undefined, now: number): void {
  const common = { key: usageRowKey(message.session_id, null, message.uuid), sessionId: message.session_id, ticketId: null, source: workload, runId: null, attempt: null, chosenModel: null, recordedAt: new Date(now).toISOString() };
  if (call === undefined) {
    usageRows.record({ ...common, ...unknownUsage(), flags: ['usage_unknown'] });
    return;
  }
  usageRows.record({
    ...common,
    model: call.models.length === 0 ? null : call.models.join(','),
    inputTokens: call.input_tokens,
    outputTokens: call.output_tokens,
    cacheReadTokens: call.cache_read_tokens,
    cacheWriteTokens: call.cache_write_tokens,
    estimatedCostUsd: call.cost_usd,
    modelUsage: modelTokensOf(message),
    flags: [],
  });
}

class CallWatch {
  private opened: { sessionId: string; uuid: string } | undefined;
  private resulted = false;

  constructor(private readonly usageRows: UsageRowSink | undefined, private readonly workload: ModelWorkload, private readonly now: () => number) {}

  observe(message: SDKMessage, call: ModelCallPayload | undefined): void {
    if (message.type === 'result') {
      this.resulted = true;
      if (this.usageRows !== undefined) recordUnattributed(this.usageRows, this.workload, message, call, this.now());
    }
    if (this.opened !== undefined || typeof message.session_id !== 'string' || typeof message.uuid !== 'string') return;
    this.opened = { sessionId: message.session_id, uuid: message.uuid };
  }

  end(): void {
    if (this.usageRows === undefined || this.opened === undefined || this.resulted) return;
    const { sessionId, uuid } = this.opened;
    this.usageRows.record({
      key: usageRowKey(sessionId, null, uuid), sessionId, ticketId: null, source: this.workload,
      runId: null, attempt: null, chosenModel: null, ...unknownUsage(), flags: ['interrupted'], recordedAt: new Date(this.now()).toISOString(),
    });
  }
}

export function meteredQuery(query: QueryFn, db: DatabaseSync, redactor: Redactor, workload: ModelWorkload, usageRows?: UsageRowSink, now: () => number = Date.now): QueryFn {
  return (params) => (async function* () {
    const started = now();
    const watch = new CallWatch(usageRows, workload, now);
    try {
      for await (const message of query(params)) {
        const call = modelCallOf(workload, message, now() - started);
        logModelCall(db, redactor, call);
        watch.observe(message, call);
        yield message;
      }
    } finally {
      watch.end();
    }
  })();
}

interface WorkloadUsage {
  workload: string;
  calls: number;
  callsPerDay: number;
  inputTokens: { p50: number; p90: number };
  outputTokens: { p50: number; p90: number };
  costPerCallUsd: number;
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

export interface LeonCauseUsage {
  cause: string;
  turns: number;
  estimatedCostUsd: number;
}

const CHANGE_KINDS: Record<HeartbeatChange['kind'], true> = {
  ready_changed: true, newly_stuck: true, newly_ended_bad: true, service_unhealthy: true, check_failing: true, secret_due: true,
  capped: true, auto_started: true, docs_gap: true, dependency_ready: true, resource_limit: true, handoff_ended: true, unconfirmed_claim: true,
};
const SOURCE_CAUSES: ReadonlyMap<string, string> = new Map([['kevin_telegram', 'Kevin chat'], ['system', 'system'], ['job', 'scheduled job']]);
const CHANGES_HEADING = 'Changes since the last heartbeat:\n';
const CHANGE_LINE = /^- ([a-z_]+):/gm;
const KICKOFF_TAG = '[Overnight kickoff]';
const UNKNOWN_CAUSE = 'unknown';

function heartbeatCause(text: string): string {
  if (text.startsWith(KICKOFF_TAG)) return 'heartbeat: overnight kickoff';
  const listed = text.split(CHANGES_HEADING)[1] ?? '';
  const found = [...listed.matchAll(CHANGE_LINE)].map((match) => match[1] ?? '');
  const kinds = [...new Set(found.filter((kind) => Object.hasOwn(CHANGE_KINDS, kind)))].sort();
  return `heartbeat: ${kinds.length === 0 ? 'nothing new' : kinds.join(' + ')}`;
}

function causeAfter(cause: string, payload: Record<string, unknown>): string {
  const source = String(payload['source']);
  if (source === 'heartbeat') return heartbeatCause(String(payload['text']));
  return SOURCE_CAUSES.get(source) ?? cause;
}

export function leonUsageByCause(db: DatabaseSync, now: Date, days: number): LeonCauseUsage[] {
  const since = new Date(now.getTime() - days * DAY_MS).toISOString();
  const rows = db.prepare("SELECT kind, payload FROM events WHERE kind IN ('message', 'model_call') AND ts >= ? ORDER BY id").all(since);
  const totals = new Map<string, { turns: number; cost: number }>();
  let cause = UNKNOWN_CAUSE;
  for (const row of rows) {
    const payload = JSON.parse(String(row['payload'])) as Record<string, unknown>;
    if (row['kind'] === 'message') {
      cause = causeAfter(cause, payload);
      continue;
    }
    if (payload['workload'] !== 'leon_chat') continue;
    const total = totals.get(cause) ?? { turns: 0, cost: 0 };
    totals.set(cause, { turns: total.turns + 1, cost: total.cost + finite(payload['cost_usd']) });
  }
  return [...totals.entries()]
    .map(([name, total]) => ({ cause: name, turns: total.turns, estimatedCostUsd: round2(total.cost) }))
    .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd);
}
