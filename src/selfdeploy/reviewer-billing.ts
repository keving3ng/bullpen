import { z } from 'zod';
import { isCreditTooLowText, isSpendLimitText } from '../usage/overflow-refusal.js';
import type { OverflowRefusal } from '../usage/overflow-refusal.js';

export type ReviewerRefusal = OverflowRefusal | 'over_budget';

const REFUSALS: readonly ReviewerRefusal[] = ['credit_exhausted', 'spend_limit', 'over_budget'];
const REFUSAL_PREFIX = 'reviewer billing refusal: ';
export const UNPRICED_REVIEWER_LINE = 'reviewer call without a reported cost';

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

function refusalOf(stdout: string): ReviewerRefusal | undefined {
  const call = failedCall(stdout);
  if (call === undefined) return undefined;
  if (call.subtype === 'error_max_budget_usd') return 'over_budget';
  const text = [call.result ?? '', ...(call.errors ?? [])].join(' ');
  if (isSpendLimitText(text)) return 'spend_limit';
  return isCreditTooLowText(text) ? 'credit_exhausted' : undefined;
}

export function reviewerRefusalLine(stdout: string): string | undefined {
  const refusal = refusalOf(stdout);
  return refusal === undefined ? undefined : `${REFUSAL_PREFIX}${refusal}`;
}

export function reviewerRefusalIn(output: string): ReviewerRefusal | undefined {
  const lines = output.split('\n');
  return REFUSALS.find((refusal) => lines.includes(`${REFUSAL_PREFIX}${refusal}`));
}

export function isReviewerBillingLine(line: string): boolean {
  return line === UNPRICED_REVIEWER_LINE || line.startsWith(REFUSAL_PREFIX);
}
