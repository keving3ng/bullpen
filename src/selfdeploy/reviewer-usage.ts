import { z } from 'zod';
import { isReviewerBillingLine } from './reviewer-billing.js';
import { usageRowKey, type ModelTokens, type UsageRow } from '../usage/usage-rows.js';

const PREFIX = 'reviewer usage: ';

const TokenCount = z.number().nonnegative().catch(0);

const ReviewerCall = z.object({
  session_id: z.string().min(1),
  total_cost_usd: z.number().nonnegative(),
  modelUsage: z.record(z.string(), z.object({
    inputTokens: TokenCount,
    outputTokens: TokenCount,
    cacheReadInputTokens: TokenCount,
    cacheCreationInputTokens: TokenCount,
  })),
});

type ReviewerCall = z.infer<typeof ReviewerCall>;

function reviewerCall(json: string): ReviewerCall | undefined {
  try {
    return ReviewerCall.safeParse(JSON.parse(json)).data;
  } catch {
    return undefined;
  }
}

export function reviewerUsageLine(stdout: string): string | undefined {
  const call = reviewerCall(stdout);
  return call === undefined ? undefined : `${PREFIX}${JSON.stringify(call)}`;
}

function usageRow(call: ReviewerCall, recordedAt: string): UsageRow {
  const modelUsage: Record<string, ModelTokens> = {};
  const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const [model, used] of Object.entries(call.modelUsage)) {
    modelUsage[model] = { inputTokens: used.inputTokens, outputTokens: used.outputTokens, cacheReadTokens: used.cacheReadInputTokens, cacheWriteTokens: used.cacheCreationInputTokens };
    totals.inputTokens += used.inputTokens;
    totals.outputTokens += used.outputTokens;
    totals.cacheReadTokens += used.cacheReadInputTokens;
    totals.cacheWriteTokens += used.cacheCreationInputTokens;
  }
  return {
    key: usageRowKey(call.session_id, null), sessionId: call.session_id, ticketId: null, source: 'release_reviewer',
    runId: null, attempt: null, chosenModel: null, model: Object.keys(modelUsage).join(',') || null, ...totals,
    estimatedCostUsd: call.total_cost_usd, modelUsage, flags: [], recordedAt,
  };
}

export function reviewerUsageRows(output: string, recordedAt: string): UsageRow[] {
  return output.split('\n').flatMap((line) => {
    const call = line.startsWith(PREFIX) ? reviewerCall(line.slice(PREFIX.length)) : undefined;
    return call === undefined ? [] : [usageRow(call, recordedAt)];
  });
}

export function withoutReviewerUsage(output: string): string {
  return output.split('\n').filter((line) => !line.startsWith(PREFIX) && !isReviewerBillingLine(line)).join('\n');
}
