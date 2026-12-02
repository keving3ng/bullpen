import type { WorkbenchClient } from '../clients/workbench.js';
import type { EventKind } from '../store/events.js';
import type { CoordinatorResult } from './result.js';

/** Why a run was ended from outside the run loop (stop(), lost lease). */
export type Termination = { kind: 'lost_claim' } | { kind: 'stopped'; reason: string } | { kind: 'shutdown' };

/** What finalize must do with the ticket. `setup_failed.message` must already be redacted. */
export type Decision =
  | { kind: 'done'; result: CoordinatorResult }
  | { kind: 'blocked'; reason: string }
  | { kind: 'limit_hit'; resetsAt: number | undefined }
  | { kind: 'setup_failed'; message: string }
  | Termination;

export interface FinalizeTarget {
  wb: WorkbenchClient;
  ticketId: string;
  claimToken: string;
}

export const NO_RESULT_REASON = 'coordinator produced no valid result';
const LIMIT_RELEASE_REASON = 'Claude usage limit reached; returning to Ready';
const REVIEW_RESOLUTION = { owner: 'agent', action: 'Leon reviews' };

export const FINAL_STATUS: Record<Exclude<Decision['kind'], 'shutdown'>, string> = {
  done: 'done',
  blocked: 'blocked',
  limit_hit: 'released',
  setup_failed: 'blocked',
  lost_claim: 'lost_claim',
  stopped: 'stopped',
};

export function decisionFromResult(result: CoordinatorResult | undefined): Decision {
  if (result === undefined) return { kind: 'blocked', reason: NO_RESULT_REASON };
  if (result.status === 'done') return { kind: 'done', result };
  return { kind: 'blocked', reason: result.blocker_reason ?? result.summary };
}

function setupFailureReason(message: string): string {
  return `Bullpen could not start the coordinator: ${message}`;
}

function formatDoneResult(result: CoordinatorResult): string {
  return `${result.summary}\n\nEvidence: ${JSON.stringify(result.evidence)}`;
}

/** The Workbench PATCH for decisions that close the ticket, or undefined for those that release or do nothing. */
function ticketPatchFor(decision: Decision): Record<string, unknown> | undefined {
  if (decision.kind === 'done') return { status: 'done', result: formatDoneResult(decision.result) };
  if (decision.kind === 'blocked') {
    return { status: 'blocked', blocker: { cause: 'verification', reason: decision.reason, resolution: REVIEW_RESOLUTION } };
  }
  if (decision.kind === 'setup_failed') {
    return {
      status: 'blocked',
      blocker: { cause: 'access_environment', reason: setupFailureReason(decision.message), resolution: REVIEW_RESOLUTION },
    };
  }
  return undefined;
}

/** Writes the decision to Workbench. lost_claim and shutdown never touch Workbench. */
export async function applyDecisionToWorkbench(target: FinalizeTarget, decision: Decision): Promise<void> {
  const { wb, ticketId, claimToken } = target;
  const patch = ticketPatchFor(decision);
  if (patch !== undefined) {
    // Re-read the version: heartbeats or humans may have bumped it since the claim.
    const version = (await wb.getTicket(ticketId)).version;
    await wb.updateTicket(ticketId, version, patch, claimToken);
    return;
  }
  if (decision.kind === 'limit_hit') await wb.release(ticketId, claimToken, LIMIT_RELEASE_REASON);
  if (decision.kind === 'stopped') await wb.release(ticketId, claimToken, decision.reason);
}

/** The event that records the decision in the log, if any. */
export function outcomeEventFor(decision: Decision): { kind: EventKind; payload: Record<string, unknown> } | undefined {
  if (decision.kind === 'done') return { kind: 'done', payload: { summary: decision.result.summary, evidence: decision.result.evidence } };
  if (decision.kind === 'blocked') return { kind: 'blocked', payload: { reason: decision.reason } };
  if (decision.kind === 'setup_failed') return { kind: 'blocked', payload: { reason: setupFailureReason(decision.message) } };
  if (decision.kind === 'limit_hit') return { kind: 'usage_pause', payload: { resetsAt: decision.resetsAt ?? null } };
  if (decision.kind === 'lost_claim') return { kind: 'error', payload: { message: 'Workbench lease lost; coordinator killed' } };
  return undefined;
}
