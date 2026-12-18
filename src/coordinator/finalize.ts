import { WorkbenchError } from '../clients/workbench.js';
import type { WorkbenchClient } from '../clients/workbench.js';
import type { EventKind } from '../store/events.js';
import type { BlockerCause, CoordinatorResult, HandoffNote, Retro } from './result.js';
import { sleep } from '../async.js';

/**
 * Why a run was ended from outside the run loop (stop(), lost lease, wall-clock limit). BULLPEN-73's self-check
 * (src/healing) ends a run as `requeued` (the claim is released, the ticket goes back to Ready) or `healing_blocked`
 * (the ticket is blocked with the cause, so it is not retried again).
 */
export type Termination =
  | { kind: 'lost_claim' }
  | { kind: 'stopped'; reason: string }
  | { kind: 'shutdown' }
  | { kind: 'timed_out'; reason: string }
  | { kind: 'requeued'; reason: string }
  | { kind: 'healing_blocked'; reason: string };

/** What finalize must do with the ticket. `setup_failed.message` must already be redacted. */
export type Decision =
  | { kind: 'done'; result: CoordinatorResult }
  /** `fromCoordinator`: the reason is the coordinator's own blocker_reason (BULLPEN-115 counts only those), not one Bullpen made. */
  | {
    kind: 'blocked'; reason: string; cause?: BlockerCause; fromCoordinator?: true; retro?: Retro;
    /** BULLPEN-163: Kevin's numbered steps (self-deploy project only). */ userAction?: string;
    /** BULLPEN-176: handed off to Kevin's foreground agent instead of blocked with steps. */ handoff?: HandoffNote;
    /** BULLPEN-176: the same block without the hand-off, written instead when the hand-off itself fails. */ unhanded?: BlockedDecision;
  }
  | { kind: 'limit_hit'; resetsAt: number | undefined }
  | { kind: 'setup_failed'; message: string }
  | Termination;

export interface FinalizeTarget {
  wb: WorkbenchClient;
  ticketId: string;
  /** Undefined for a ticket whose claim was already released (blocked while its self-deploy awaited Kevin). */
  claimToken: string | undefined;
  /** Applied to every string sent to Workbench. */
  redact: (text: string) => string;
  /** Base backoff between updateTicket attempts; attempt n waits n × this. */
  retryDelayMs: number;
  /**
   * Sent as Workbench's `retroactive_reason` with a done that has no claim to complete under (a parked
   * self-deploy's ticket: blocked tickets cannot be claimed). Workbench records it as a retroactive completion.
   */
  retroactiveReason?: string;
  /**
   * BULLPEN-163: sent as Workbench's `reason` with a patch that is not a done, for a ticket that may still sit in
   * review (a legacy PR-mode ticket): Workbench refuses to withdraw a task from review without one.
   */
  withdrawReason?: string;
}

export const NO_RESULT_REASON = 'coordinator produced no valid result';
/** Total updateTicket attempts before finalize gives up. */
export const FINALIZE_ATTEMPTS = 3;
const LIMIT_RELEASE_REASON = 'Claude usage limit reached; returning to Ready';
const REVIEW_RESOLUTION = { owner: 'agent', action: 'Leon reviews' };
/** BULLPEN-163: merged work that is not live yet; the release job ships it and closes the ticket (src/release/). */
export const AWAITING_RELEASE_ACTION = 'ships with next self-deploy';
const AWAITING_RELEASE_RESOLUTION = { owner: 'agent', action: AWAITING_RELEASE_ACTION };
const USER_STEPS_ACTION = 'Do the numbered steps in user_action, then move the ticket back to Ready';
/** BULLPEN-176: the resolution of a ticket handed off to Kevin's foreground agent. */
export const HANDOFF_ACTION = 'Foreground hand-off: paste the brief in the hand-off comment into your laptop agent; it closes the ticket or comments';
const AWAITING_RELEASE_CAUSE: BlockerCause = 'dependency';
const DEFAULT_BLOCKED_CAUSE: BlockerCause = 'verification';
/** Never cause `dependency`: the dependency sweep (src/leon/dependency-unblock.ts) clears those by itself. */
const STOPPED_CAUSE = 'user_input';
const STOPPED_RESOLUTION = { owner: 'user', action: 'Move the ticket back to Ready to resume it' };
const HTTP_CONFLICT = 409;
const HTTP_SERVER_ERROR_MIN = 500;
const STATUS_UNREACHABLE = 0;

export const FINAL_STATUS: Record<Exclude<Decision['kind'], 'shutdown'>, string> = {
  done: 'done',
  blocked: 'blocked',
  limit_hit: 'released',
  setup_failed: 'blocked',
  lost_claim: 'lost_claim',
  stopped: 'stopped',
  timed_out: 'blocked',
  requeued: 'released',
  healing_blocked: 'blocked',
};

/**
 * `acceptsCause`: only the self-deploy project may name a blocker cause or Kevin's steps (BULLPEN-163); elsewhere the
 * cause is verification and the steps are appended to the reason for Leon.
 */
export function decisionFromResult(result: CoordinatorResult | undefined, acceptsCause: boolean): Decision {
  if (result === undefined) return { kind: 'blocked', reason: NO_RESULT_REASON };
  if (result.status === 'done') return { kind: 'done', result };
  const reason = result.blocker_reason ?? result.summary;
  const retro = result.retro === undefined ? {} : { retro: result.retro };
  const userAction = result.user_action;
  // BULLPEN-176: any project's run may hand off instead of blocking with steps; its steps go into the brief.
  if (result.handoff !== undefined) {
    const { handoff, ...withoutHandoff } = result;
    const unhanded = decisionFromResult(withoutHandoff, acceptsCause) as BlockedDecision;
    const done = userAction === undefined ? handoff.done : [...(handoff.done ?? []), `Steps the run named: ${userAction}`];
    // BULLPEN-176 reviewer finding: a hand-off names no cause of its own; the project's rules (BULLPEN-163) decide it
    // exactly as for the same block without one, so a run outside the self-deploy project never sets user_input.
    const cause = unhanded.cause === undefined ? {} : { cause: unhanded.cause };
    return { kind: 'blocked', reason, ...cause, handoff: { ...handoff, ...(done === undefined ? {} : { done }) }, unhanded, fromCoordinator: true, ...retro };
  }
  if (!acceptsCause) {
    const withSteps = userAction === undefined ? reason : `${reason}\n\nSteps for Kevin:\n${userAction}`;
    return { kind: 'blocked', reason: withSteps, fromCoordinator: true, ...retro };
  }
  if (userAction !== undefined) return { kind: 'blocked', reason, cause: 'user_input', userAction, fromCoordinator: true, ...retro };
  if (result.blocker_cause === undefined) return { kind: 'blocked', reason, fromCoordinator: true, ...retro };
  return { kind: 'blocked', reason, cause: result.blocker_cause, fromCoordinator: true, ...retro };
}

export type BlockedDecision = Extract<Decision, { kind: 'blocked' }>;

/** Who resolves a coordinator's block: Kevin with his steps, the release job for merged work, else Leon. */
function blockedResolution(decision: Extract<Decision, { kind: 'blocked' }>): Record<string, unknown> {
  if (decision.handoff !== undefined) return { owner: 'user', action: HANDOFF_ACTION };
  if (decision.userAction !== undefined) return { owner: 'user', action: USER_STEPS_ACTION, user_action: decision.userAction };
  if (decision.cause === AWAITING_RELEASE_CAUSE) return AWAITING_RELEASE_RESOLUTION;
  return REVIEW_RESOLUTION;
}

function setupFailureReason(message: string): string {
  return `Bullpen could not start the coordinator: ${message}`;
}

function healingBlockReason(reason: string): string {
  return `Bullpen's self-check stopped retrying: ${reason}`;
}

function requeueReason(reason: string): string {
  return `Bullpen's self-check ended the run and returned the ticket to Ready: ${reason}`;
}

function formatDoneResult(result: CoordinatorResult): string {
  return `${result.summary}\n\nEvidence: ${JSON.stringify(result.evidence)}`;
}

function blockedPatch(cause: string, reason: string, resolution: Record<string, unknown> = REVIEW_RESOLUTION): Record<string, unknown> {
  return { status: 'blocked', blocker: { cause, reason, resolution } };
}

/** The Workbench PATCH for decisions that close the ticket, or undefined for those that release or do nothing.
 * Done sends blocker: null, so a ticket finished after an approval-wait block (the retroactive close in
 * applyDecisionToWorkbench spreads this patch) keeps no stale blocker. */
function ticketPatchFor(decision: Decision): Record<string, unknown> | undefined {
  if (decision.kind === 'done') return { status: 'done', blocker: null, result: formatDoneResult(decision.result) };
  if (decision.kind === 'blocked') return blockedPatch(decision.cause ?? DEFAULT_BLOCKED_CAUSE, decision.reason, blockedResolution(decision));
  if (decision.kind === 'setup_failed') return blockedPatch('access_environment', setupFailureReason(decision.message));
  if (decision.kind === 'timed_out') return blockedPatch('resource', decision.reason);
  if (decision.kind === 'healing_blocked') return blockedPatch('resource', healingBlockReason(decision.reason));
  return undefined;
}

/** Redacts every string leaf of a JSON-like value (objects, arrays, strings); other values pass through. */
export function redactDeep(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, redact));
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) out[key] = redactDeep(item, redact);
  return out;
}

/** 409 (version moved) and transient failures (unreachable, 5xx) are worth another attempt. */
function isRetryable(error: unknown): boolean {
  if (!(error instanceof WorkbenchError)) return false;
  return error.status === HTTP_CONFLICT || error.status === STATUS_UNREACHABLE || error.status >= HTTP_SERVER_ERROR_MIN;
}

/** Re-reads the version and PATCHes, up to FINALIZE_ATTEMPTS times on retryable errors; throws the last error. */
async function updateWithRetry(target: FinalizeTarget, patch: Record<string, unknown>): Promise<void> {
  const { wb, ticketId, claimToken } = target;
  const safePatch = redactDeep(patch, target.redact) as Record<string, unknown>;
  for (let attempt = 1; ; attempt += 1) {
    // Re-read the version every time: heartbeats or humans may have bumped it.
    const failure = await updateOnce(wb, ticketId, safePatch, claimToken);
    if (failure === undefined) return;
    if (attempt >= FINALIZE_ATTEMPTS || !isRetryable(failure.error)) throw failure.error;
    await sleep(target.retryDelayMs * attempt);
  }
}

/** One re-read and PATCH; the thrown error, or undefined when it went through. */
async function updateOnce(wb: FinalizeTarget['wb'], ticketId: string, patch: Record<string, unknown>, claimToken: string | undefined): Promise<{ error: unknown } | undefined> {
  try {
    const version = (await wb.getTicket(ticketId)).version;
    await wb.updateTicket(ticketId, version, patch, claimToken);
    return undefined;
  } catch (error) {
    return { error };
  }
}

/**
 * A stopped run's ticket is blocked, so nothing picks it up until someone moves it. If the PATCH fails, the claim is
 * released to blocked instead, never to Ready. Without a claim the ticket is already blocked (parked self-deploy).
 */
async function blockStopped(target: FinalizeTarget, reason: string): Promise<void> {
  const blocker = { cause: STOPPED_CAUSE, reason: target.redact(`Run stopped: ${reason}`), resolution: STOPPED_RESOLUTION };
  try {
    await updateWithRetry(target, { status: 'blocked', blocker });
  } catch {
    if (target.claimToken === undefined) return;
    await target.wb.release(target.ticketId, target.claimToken, target.redact(reason), blocker);
  }
}

/** Writes the decision to Workbench; throws when the write ultimately fails. lost_claim and shutdown never touch Workbench. */
export async function applyDecisionToWorkbench(target: FinalizeTarget, decision: Decision): Promise<void> {
  const patch = ticketPatchFor(decision);
  if (patch !== undefined) {
    // Every close, retroactive or not, is this patch (a done one carries blocker: null).
    const retroactive = decision.kind === 'done' && target.claimToken === undefined && target.retroactiveReason !== undefined;
    const withdraw = decision.kind !== 'done' && target.withdrawReason !== undefined ? { reason: target.withdrawReason } : {};
    await updateWithRetry(target, retroactive ? { ...patch, retroactive_reason: target.retroactiveReason } : { ...patch, ...withdraw });
    return;
  }
  if (decision.kind === 'limit_hit' && target.claimToken !== undefined) await target.wb.release(target.ticketId, target.claimToken, LIMIT_RELEASE_REASON);
  if (decision.kind === 'stopped') await blockStopped(target, decision.reason);
  if (decision.kind === 'requeued' && target.claimToken !== undefined) await target.wb.release(target.ticketId, target.claimToken, target.redact(requeueReason(decision.reason)));
}

/** The event that records the decision in the log, if any. */
export function outcomeEventFor(decision: Decision): { kind: EventKind; payload: Record<string, unknown> } | undefined {
  if (decision.kind === 'done') return { kind: 'done', payload: { summary: decision.result.summary, evidence: decision.result.evidence } };
  if (decision.kind === 'blocked') return { kind: 'blocked', payload: decision.cause === undefined ? { reason: decision.reason } : { reason: decision.reason, cause: decision.cause } };
  if (decision.kind === 'setup_failed') return { kind: 'blocked', payload: { reason: setupFailureReason(decision.message) } };
  if (decision.kind === 'timed_out') return { kind: 'blocked', payload: { reason: decision.reason } };
  if (decision.kind === 'healing_blocked') return { kind: 'blocked', payload: { reason: healingBlockReason(decision.reason) } };
  if (decision.kind === 'limit_hit') return { kind: 'usage_pause', payload: { resetsAt: decision.resetsAt ?? null } };
  if (decision.kind === 'lost_claim') return { kind: 'error', payload: { message: 'Workbench lease lost; coordinator killed' } };
  return undefined;
}
