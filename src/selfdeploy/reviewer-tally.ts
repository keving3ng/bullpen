import { remainingRunBudgetUsd } from '../usage/overflow.js';
import { reviewerRefusal } from './reviewer-billing.js';
import type { ReviewerRefusal, ReviewerReport } from './reviewer-billing.js';
import { reviewerCall } from './reviewer-usage.js';
import type { ReviewerCall } from './reviewer-usage.js';
import { PARALLEL_PARTS } from './reviewer.js';

export interface ReviewerSlot {
  shareUsd: number | undefined;
  neverStarted(): void;
  answered(stdout: string): void;
}

export interface ReviewerTally {
  reserve(): ReviewerSlot;
  report(): ReviewerReport;
}

export function createReviewerTally(budgetUsd: number | undefined): ReviewerTally {
  const calls: ReviewerCall[] = [];
  let spentUsd = 0;
  let refusal: ReviewerRefusal | undefined;

  function note(found: ReviewerRefusal | undefined): void {
    if (found === undefined) return;
    refusal = found === 'over_budget' ? (refusal ?? found) : found;
  }

  function nextShare(totalUsd: number): number {
    const shareUsd = Math.min(remainingRunBudgetUsd(totalUsd, spentUsd), remainingRunBudgetUsd(totalUsd / PARALLEL_PARTS, 0));
    if (shareUsd > 0) return shareUsd;
    note('over_budget');
    throw new Error('the reviewer budget is used up');
  }

  function reserve(): ReviewerSlot {
    const shareUsd = budgetUsd === undefined ? undefined : nextShare(budgetUsd);
    const heldUsd = shareUsd ?? 0;
    let chargedUsd = 0;
    const charge = (costUsd: number): void => {
      spentUsd += costUsd - chargedUsd;
      chargedUsd = costUsd;
    };
    charge(heldUsd);
    return {
      shareUsd,
      neverStarted: () => charge(0),
      answered: (stdout) => {
        const call = reviewerCall(stdout);
        if (call !== undefined) calls.push(call);
        if (call !== undefined) charge(call.total_cost_usd);
        note(reviewerRefusal(stdout));
      },
    };
  }

  return { reserve, report: () => ({ calls: [...calls], costUsd: spentUsd, refusal }) };
}
