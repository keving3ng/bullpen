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

export const OUTPUT_TOKENS_FLOOR_PER_MESSAGE = 600;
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

export class AttemptUsageMeter {
  private readonly byMessageId = new Map<string, MessageUsage>();

  observe(usage: MessageUsage): void {
    this.byMessageId.set(usage.messageId, usage);
  }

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

  estimateUsd(): number | undefined {
    if (this.byMessageId.size === 0) return undefined;
    let total = 0;
    for (const usage of this.byMessageId.values()) total += messageCostUsd(usage);
    return total;
  }
}
