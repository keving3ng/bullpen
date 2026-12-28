import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ReviewerRefusal, ReviewerReport } from '../selfdeploy/reviewer-billing.js';
import { reviewerUsageRow } from '../selfdeploy/reviewer-usage.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { tierVerdict } from '../usage/failover.js';
import type { FailoverCaps } from '../usage/failover.js';
import { OVERFLOW_RUN_BUDGET_USD } from '../usage/overflow.js';
import { markOverflowRefusal } from '../usage/overflow-refusal.js';
import type { UsageRowSink } from '../usage/usage-rows.js';
import type { ReleaseRunOutcome } from './workspace.js';

const ACTOR = 'release';
const NOTHING_RAN: ReviewerReport = { calls: [], costUsd: 0 };

export interface ReviewerLedger {
  db: DatabaseSync;
  redactor: Redactor;
  caps: FailoverCaps;
  tz: string;
  now: () => Date;
  usageRows?: UsageRowSink | undefined;
}

export interface ReviewerCredential {
  key: string;
  value: string;
  budgetUsd?: number | undefined;
}

export interface ReviewerSpend {
  credential: ReviewerCredential;
  onReviewed: (report: ReviewerReport) => void;
  finish: (outcome: ReleaseRunOutcome) => ReviewerRefusal | undefined;
}

function usageRecorder(ledger: ReviewerLedger): (report: ReviewerReport) => void {
  const recorded = new Set<string>();
  return (report) => {
    for (const call of report.calls.filter((made) => !recorded.has(made.session_id))) {
      recorded.add(call.session_id);
      ledger.usageRows?.record(reviewerUsageRow(call, ledger.now().toISOString()));
    }
  };
}

function reportOf(outcome: ReleaseRunOutcome): ReviewerReport | undefined {
  return outcome.reviewer ?? (outcome.step === 'self-deploy' ? undefined : NOTHING_RAN);
}

function unmetered(ledger: ReviewerLedger, credential: ReviewerCredential): ReviewerSpend {
  const record = usageRecorder(ledger);
  return {
    credential,
    onReviewed: record,
    finish: (outcome) => {
      if (outcome.reviewer !== undefined) record(outcome.reviewer);
      return undefined;
    },
  };
}

function reservedBudget(ledger: ReviewerLedger, grantedUsd: number): number | undefined {
  const verdict = tierVerdict({ db: ledger.db, caps: ledger.caps, provider: 'anthropic', purpose: 'essential', now: ledger.now(), tz: ledger.tz });
  return verdict.open ? Math.min(grantedUsd, verdict.budgetUsd) : undefined;
}

function metered(ledger: ReviewerLedger, releaseId: string, credential: ReviewerCredential, budgetUsd: number): ReviewerSpend {
  const { db, redactor, caps, tz } = ledger;
  const runId = `release:${releaseId}:${randomUUID()}`;
  const charge = (costUsd: number, reserved: boolean): void => {
    const payload = { runId, provider: 'anthropic', costUsd, release: releaseId, ...(reserved ? { reserved } : {}) };
    appendEvent(db, redactor, { actor: ACTOR, kind: 'overflow_run', payload });
  };
  const record = usageRecorder(ledger);
  const settle = (report: ReviewerReport): void => {
    record(report);
    charge(report.costUsd, false);
    const { refusal } = report;
    if (refusal === undefined || refusal === 'over_budget') return;
    if (!markOverflowRefusal({ db, caps, tz, now: ledger.now(), provider: 'anthropic' }, refusal)) return;
    appendEvent(db, redactor, { actor: ACTOR, kind: 'error', payload: { stage: refusal, provider: 'anthropic', release: releaseId } });
  };
  charge(budgetUsd, true);
  return {
    credential: { ...credential, budgetUsd },
    onReviewed: settle,
    finish: (outcome) => {
      const report = reportOf(outcome);
      if (report === undefined) return undefined;
      settle(report);
      const fullBudget = report.refusal === 'over_budget' && budgetUsd >= OVERFLOW_RUN_BUDGET_USD;
      return fullBudget ? undefined : report.refusal;
    },
  };
}

export function openReviewerSpend(ledger: ReviewerLedger, releaseId: string, credential: ReviewerCredential): ReviewerSpend | undefined {
  if (credential.budgetUsd === undefined) return unmetered(ledger, credential);
  const budgetUsd = reservedBudget(ledger, credential.budgetUsd);
  return budgetUsd === undefined ? undefined : metered(ledger, releaseId, credential, budgetUsd);
}
