import type { DatabaseSync } from 'node:sqlite';
import { reviewerRefusalIn, UNPRICED_REVIEWER_LINE } from '../selfdeploy/reviewer-billing.js';
import type { ReviewerRefusal } from '../selfdeploy/reviewer-billing.js';
import { reviewerUsageRows } from '../selfdeploy/reviewer-usage.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import type { FailoverCaps } from '../usage/failover.js';
import { OVERFLOW_RUN_BUDGET_USD } from '../usage/overflow.js';
import { markOverflowRefusal } from '../usage/overflow-refusal.js';

const ACTOR = 'release';

export interface ReviewerCharge {
  db: DatabaseSync;
  redactor: Redactor;
  caps: FailoverCaps;
  tz: string;
  now: Date;
  releaseId: string;
  budgetUsd: number;
  output: string;
}

function reviewerCostUsd(charge: ReviewerCharge): number {
  const priced = reviewerUsageRows(charge.output, charge.now.toISOString()).reduce((sum, row) => sum + (row.estimatedCostUsd ?? 0), 0);
  const unpriced = charge.output.split('\n').filter((line) => line === UNPRICED_REVIEWER_LINE).length;
  return priced + unpriced * charge.budgetUsd;
}

function ceilingRefusal(refusal: ReviewerRefusal | undefined, budgetUsd: number): ReviewerRefusal | undefined {
  return refusal === 'over_budget' && budgetUsd >= OVERFLOW_RUN_BUDGET_USD ? undefined : refusal;
}

export function settleReviewerOverflow(charge: ReviewerCharge): ReviewerRefusal | undefined {
  const { db, redactor, caps, tz, now, releaseId } = charge;
  const costUsd = reviewerCostUsd(charge);
  if (costUsd > 0) appendEvent(db, redactor, { actor: ACTOR, kind: 'overflow_run', payload: { provider: 'anthropic', costUsd, release: releaseId } });
  const refusal = ceilingRefusal(reviewerRefusalIn(charge.output), charge.budgetUsd);
  if (refusal === undefined || refusal === 'over_budget') return refusal;
  if (markOverflowRefusal({ db, caps, tz, now, provider: 'anthropic' }, refusal)) {
    appendEvent(db, redactor, { actor: ACTOR, kind: 'error', payload: { stage: refusal, provider: 'anthropic', release: releaseId } });
  }
  return refusal;
}
