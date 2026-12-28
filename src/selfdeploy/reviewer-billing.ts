import { z } from 'zod';
import { isCreditTooLowText, isSpendLimitText } from '../usage/overflow-refusal.js';
import type { OverflowRefusal } from '../usage/overflow-refusal.js';
import type { ReviewerCall } from './reviewer-usage.js';

export type ReviewerRefusal = OverflowRefusal | 'over_budget';

export interface ReviewerReport {
  calls: ReviewerCall[];
  costUsd: number;
  refusal?: ReviewerRefusal | undefined;
}

const FailedCall = z.object({
  is_error: z.literal(true),
  subtype: z.string().optional(),
  result: z.string().optional(),
  errors: z.array(z.string()).optional(),
});

function failedCall(stdout: string): z.infer<typeof FailedCall> | undefined {
  try {
    return FailedCall.safeParse(JSON.parse(stdout)).data;
  } catch {
    return undefined;
  }
}

export function reviewerRefusal(stdout: string): ReviewerRefusal | undefined {
  const call = failedCall(stdout);
  if (call === undefined) return undefined;
  if (call.subtype === 'error_max_budget_usd') return 'over_budget';
  const text = [call.result ?? '', ...(call.errors ?? [])].join(' ');
  if (isSpendLimitText(text)) return 'spend_limit';
  return isCreditTooLowText(text) ? 'credit_exhausted' : undefined;
}
