// BULLPEN-129: what the SDK's advisor tool did in one turn (Haiku executor consulting Opus), read from the SDK messages.
// The advisor is the API's server-side advisor tool (advisor_20260301), switched on through the SDK setting
// `advisorModel`. Its advice comes back encrypted (Opus 5.5), so Bullpen logs why the executor asked, how many tokens
// and dollars the advisor model used, and how long each consulting step took; never the advice itself.
import type { DatabaseSync } from 'node:sqlite';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

const ADVISOR_BLOCK_NAME = 'advisor';
const MAX_REASON_CHARS = 300;

export interface AdvisorCall {
  /** The executor's text just before the call in the same message (its stated reason), clipped; '' when it wrote none. */
  reason: string;
  /** Time from the previous SDK message to the one carrying the call: the step the advisor ran in (an upper bound). */
  ms: number;
}

export interface AdvisorUse {
  calls: AdvisorCall[];
  /** Input plus output tokens the advisor model used in the turn (cache reads and writes included). */
  tokens: number;
  /** The advisor model's share of the turn's list-price cost. */
  costUsd: number;
  /** The whole turn's list-price cost (executor plus advisor); 0 when the SDK reported none. */
  turnCostUsd: number;
}

type Block = { type?: string; name?: string; text?: string };

/** The advisor calls in one assistant message, each with the text the executor wrote before it. */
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

/** Collects the advisor calls of one query; feed it every message, read `use()` after the result. */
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

/** One `advisor` event per turn that consulted the advisor: each call's reason and latency, and the turn's advisor tokens and cost. */
export function logAdvisorUse(db: DatabaseSync, redactor: Redactor, actor: string, fn: string, use: AdvisorUse): void {
  if (use.calls.length === 0) return;
  appendEvent(db, redactor, {
    actor, kind: 'advisor',
    payload: { fn, calls: use.calls, tokens: use.tokens, cost_usd: use.costUsd, turn_cost_usd: use.turnCostUsd },
  });
}
