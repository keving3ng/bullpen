import type { DatabaseSync } from 'node:sqlite';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

const ADVISOR_BLOCK_NAME = 'advisor';
const MAX_REASON_CHARS = 300;

export interface AdvisorCall {
  reason: string;
  ms: number;
}

export interface AdvisorUse {
  calls: AdvisorCall[];
  tokens: number;
  costUsd: number;
  turnCostUsd: number;
}

type Block = { type?: string; name?: string; text?: string };

function callsIn(message: SDKMessage): string[] {
  if (message.type !== 'assistant') return [];
  const reasons: string[] = [];
  let lastText = '';
  for (const block of message.message.content as Block[]) {
    if (block.type === 'text' && typeof block.text === 'string') lastText = block.text.trim();
    if (block.name === ADVISOR_BLOCK_NAME) {
      reasons.push(lastText.length <= MAX_REASON_CHARS ? lastText : `${lastText.slice(0, MAX_REASON_CHARS)}…`);
      lastText = '';
    }
  }
  return reasons;
}

export function advisorTally(advisorModel: string, now: () => number = Date.now): { see(message: SDKMessage): void; use(): AdvisorUse } {
  const calls: AdvisorCall[] = [];
  let tokens = 0;
  let costUsd = 0;
  let turnCostUsd = 0;
  let last = now();
  return {
    see(message) {
      const at = now();
      for (const reason of callsIn(message)) calls.push({ reason, ms: at - last });
      last = at;
      if (message.type !== 'result') return;
      turnCostUsd = message.total_cost_usd ?? 0;
      for (const [model, usage] of Object.entries(message.modelUsage ?? {})) {
        if (!model.startsWith(advisorModel)) continue;
        tokens += usage.inputTokens + usage.outputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens;
        costUsd += usage.costUSD;
      }
    },
    use: () => ({ calls: [...calls], tokens, costUsd, turnCostUsd }),
  };
}

export function logAdvisorUse(db: DatabaseSync, redactor: Redactor, actor: string, fn: string, use: AdvisorUse): void {
  if (use.calls.length === 0) return;
  appendEvent(db, redactor, {
    actor, kind: 'advisor',
    payload: { fn, calls: use.calls, tokens: use.tokens, cost_usd: use.costUsd, turn_cost_usd: use.turnCostUsd },
  });
}
