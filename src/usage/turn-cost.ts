import type { DatabaseSync } from 'node:sqlite';
import type { ModelUsage, SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type { QueryFn } from '../leon/agent.js';

const RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;
const COUNTERS = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens', 'webSearchRequests', 'costUSD'] as const;

interface SessionTotals {
  costUsd: number;
  modelUsage: Record<string, ModelUsage>;
}

const NEW_SESSION: SessionTotals = { costUsd: 0, modelUsage: {} };

function takeTotals(db: DatabaseSync, sessionId: string): SessionTotals | undefined {
  try {
    const row = db.prepare('DELETE FROM session_totals WHERE session_id = ? RETURNING total_cost_usd, model_usage').get(sessionId);
    if (row === undefined) return undefined;
    return { costUsd: Number(row['total_cost_usd']), modelUsage: JSON.parse(String(row['model_usage'])) as Record<string, ModelUsage> };
  } catch {
    return undefined;
  }
}

function saveTotals(db: DatabaseSync, sessionId: string, totals: SessionTotals, now: Date): void {
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * DAY_MS).toISOString();
  try {
    db.prepare('INSERT OR REPLACE INTO session_totals (session_id, total_cost_usd, model_usage, updated_at) VALUES (?, ?, ?, ?)')
      .run(sessionId, totals.costUsd, JSON.stringify(totals.modelUsage), now.toISOString());
    db.prepare('DELETE FROM session_totals WHERE updated_at < ?').run(cutoff);
  } catch {}
}

function modelDifference(total: ModelUsage, before: ModelUsage | undefined): ModelUsage | undefined {
  const turn = { ...total };
  for (const counter of COUNTERS) {
    turn[counter] = (total[counter] ?? 0) - (before?.[counter] ?? 0);
    if (turn[counter] < 0) return undefined;
  }
  return turn;
}

function turnTotals(total: SessionTotals, before: SessionTotals): SessionTotals | undefined {
  const costUsd = total.costUsd - before.costUsd;
  if (costUsd < 0) return undefined;
  const modelUsage: Record<string, ModelUsage> = {};
  for (const [model, usage] of Object.entries(total.modelUsage)) {
    const turn = modelDifference(usage, before.modelUsage[model]);
    if (turn === undefined) return undefined;
    if (COUNTERS.some((counter) => turn[counter] > 0)) modelUsage[model] = turn;
  }
  return { costUsd, modelUsage };
}

function withTurnTotals(message: SDKResultMessage, turn: SessionTotals | undefined): SDKMessage {
  return { ...message, total_cost_usd: turn?.costUsd, modelUsage: turn?.modelUsage } as SDKMessage;
}

export function perTurnTotals(query: QueryFn, db: DatabaseSync, now: () => Date = () => new Date()): QueryFn {
  return (params) => (async function* () {
    const resumed = params.options?.resume;
    const before = resumed === undefined ? NEW_SESSION : takeTotals(db, resumed);
    for await (const message of query(params)) {
      if (message.type !== 'result') {
        yield message;
        continue;
      }
      const total = { costUsd: message.total_cost_usd, modelUsage: message.modelUsage };
      const turn = before === undefined ? undefined : turnTotals(total, before);
      const firstKnownSum = before === undefined && message.subtype === 'success' && !message.is_error;
      if (turn !== undefined || firstKnownSum) saveTotals(db, message.session_id, total, now());
      yield withTurnTotals(message, turn);
    }
  })();
}
