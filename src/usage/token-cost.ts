/**
 * BULLPEN-172: what an API-billed run cost, worked out from the per-message token usage in its stream, for the
 * runs that never reported `total_cost_usd` (killed by a restart or stopped before the final `result` line).
 *
 * Prices are US dollars per million tokens at the published Anthropic API list prices (checked 2026-12-14; claude-opus-5-6 and claude-sonnet-5-6 checked 2026-12-24).
 * Cache reads are 0.05x the input price on the Opus 5 models; cache writes are 1.25x (5 minute) or 2x (1 hour).
 */
import type { ModelTokens } from './usage-rows.js';

export interface TokenPrices {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
}

const OPUS_5_6: TokenPrices = { inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2 };
const OPUS_5_5: TokenPrices = { inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2 };
const SONNET_5_6: TokenPrices = { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1 };
const SONNET_5_5: TokenPrices = { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1 };
/** A model not in the table is priced at the Fable 5.1 rates, the highest published, so an unknown model never undercounts. */
const UNKNOWN_MODEL_PRICES: TokenPrices = { inputPerMTok: 10, outputPerMTok: 50, cacheReadPerMTok: 0.25 };

const PRICES_BY_MODEL_PREFIX: ReadonlyArray<readonly [string, TokenPrices]> = [
  ['claude-opus-5-6', OPUS_5_6],
  ['claude-opus-5-5', OPUS_5_5],
  ['claude-sonnet-5-6', SONNET_5_6],
  ['claude-sonnet-5-5', SONNET_5_5],
];

const TOKENS_PER_MTOK = 1_000_000;
const CACHE_WRITE_5M_MULTIPLIER = 1.25;
const CACHE_WRITE_1H_MULTIPLIER = 2;

/**
 * The `output_tokens` on a streamed assistant line is a placeholder from the start of the message (2 to 50 tokens),
 * and thinking tokens are never shown. Across the 17 completed December overflow runs the gap between the reported
 * cost and the cost of the visible tokens works out to a median of about 600 output tokens per message, so a message
 * is never counted as fewer.
 */
export const OUTPUT_TOKENS_FLOOR_PER_MESSAGE = 600;
/** Charged to a started run that was stopped before any assistant message arrived (one cold-cache request). */
export const NO_USAGE_FLOOR_USD = 0.1;

export interface MessageUsage {
  messageId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
}

export function pricesFor(model: string): TokenPrices {
  const match = PRICES_BY_MODEL_PREFIX.find(([prefix]) => model.startsWith(prefix));
  return match === undefined ? UNKNOWN_MODEL_PRICES : match[1];
}

export interface CostOptions {
  /** Output tokens counted as a minimum. The stream's own count is a placeholder; Anthropic's report is exact, so it passes 0. */
  outputTokensFloor: number;
}

const STREAMED_MESSAGE: CostOptions = { outputTokensFloor: OUTPUT_TOKENS_FLOOR_PER_MESSAGE };

export function messageCostUsd(usage: MessageUsage, options: CostOptions = STREAMED_MESSAGE): number {
  const prices = pricesFor(usage.model);
  const outputTokens = Math.max(usage.outputTokens, options.outputTokensFloor);
  const dollars =
    usage.inputTokens * prices.inputPerMTok +
    outputTokens * prices.outputPerMTok +
    usage.cacheReadTokens * prices.cacheReadPerMTok +
    usage.cacheWrite5mTokens * prices.inputPerMTok * CACHE_WRITE_5M_MULTIPLIER +
    usage.cacheWrite1hTokens * prices.inputPerMTok * CACHE_WRITE_1H_MULTIPLIER;
  return dollars / TOKENS_PER_MTOK;
}

/** One attempt's assistant messages. The stream repeats a message's usage on each of its content blocks: the last line per id wins. */
export class AttemptUsageMeter {
  private readonly byMessageId = new Map<string, MessageUsage>();

  observe(usage: MessageUsage): void {
    this.byMessageId.set(usage.messageId, usage);
  }

  /**
   * BULLPEN-219: the streamed input and cache tokens summed, overall and per model, for an attempt whose result line
   * never came. Streamed output counts are placeholders, so output is not measured (null). Undefined until a message.
   */
  tokens(): { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; byModel: Record<string, ModelTokens> } | undefined {
    if (this.byMessageId.size === 0) return undefined;
    const totals = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, byModel: {} as Record<string, ModelTokens> };
    for (const usage of this.byMessageId.values()) {
      const share = totals.byModel[usage.model];
      const cacheWrite = usage.cacheWrite5mTokens + usage.cacheWrite1hTokens;
      totals.byModel[usage.model] = {
        inputTokens: (share?.inputTokens ?? 0) + usage.inputTokens,
        outputTokens: null,
        cacheReadTokens: (share?.cacheReadTokens ?? 0) + usage.cacheReadTokens,
        cacheWriteTokens: (share?.cacheWriteTokens ?? 0) + cacheWrite,
      };
      totals.inputTokens += usage.inputTokens;
      totals.cacheReadTokens += usage.cacheReadTokens;
      totals.cacheWriteTokens += cacheWrite;
    }
    return totals;
  }

  /** Undefined until a message has been seen. */
  estimateUsd(): number | undefined {
    if (this.byMessageId.size === 0) return undefined;
    let total = 0;
    for (const usage of this.byMessageId.values()) total += messageCostUsd(usage);
    return total;
  }
}
