import { WorkbenchError } from '../clients/workbench.js';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { EventKind } from '../store/events.js';
import { outageReason } from '../outage-retry.js';
import type { OutageService } from '../outage-retry.js';
import type { BlockerCause, CoordinatorResult, Retro } from './result.js';
import { sleep } from '../async.js';
import { configChangeEventFields, configChangePatch } from './config-change.js';
import type { KevinQuestion } from '../blockers/format.js';
import type { WorkbenchQuestionClient } from '../clients/workbench.js';
import type { ConfigChangeWait } from './config-change.js';
import { RELEASE_STOP_OUTCOME } from '../run-outcomes.js';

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
  | { kind: typeof RELEASE_STOP_OUTCOME; reason: string }
  | { kind: 'healing_blocked'; reason: string };

/** What finalize must do with the ticket. `setup_failed.message` must already be redacted. */
export type Decision =
  | { kind: 'done'; result: CoordinatorResult }
  /** `fromCoordinator`: the reason is the coordinator's own blocker_reason (BULLPEN-115 counts only those), not one Bullpen made. */
  | { kind: 'blocked'; reason: string; cause?: BlockerCause; releaseCommit?: string; /** BULLPEN-427: the finished run's `## Proof`, when only the release is left. */ releaseProof?: string; /** BULLPEN-427: the main commit a finished self-deploy project run says waits only for its release. */ mergedCommit?: string; /** BULLPEN-427: `mergedCommit`, once Bullpen saw it on main and not live: the block waits on it. */ releaseWait?: string; fromCoordinator?: true; retro?: Retro; /** BULLPEN-163: Kevin's numbered steps (self-deploy project only). */ userAction?: string; /** BULLPEN-216: the deploy waits on Keg's change request. */ configChange?: ConfigChangeWait }
  | { kind: 'limit_hit'; resetsAt: number | undefined }
  | { kind: 'setup_failed'; message: string; /** BULLPEN-193: GitHub or the vault was down: Bullpen retries once it answers. */ outage?: OutageService }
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
   * Numbered steps for Kevin are filed as a hands_on question when this is set and the ticket is claimed. Undefined, or
   * Workbench refusing the filing, keeps the steps on the ticket as a user-owned blocker (as before).
   */
  questions?: WorkbenchQuestionClient;
  /**
   * BULLPEN-163: sent as Workbench's `reason` with a patch that is not a done, for a ticket that may still sit in
   * review (a legacy PR-mode ticket): Workbench refuses to withdraw a task from review without one.
   */
  withdrawReason?: string;
}

export const NO_RESULT_REASON = 'coordinator produced no valid result';
/** BULLPEN-418: the blocker reason for a run with no valid result names why (readResultFile's problem). */
export function noResultReason(problem: string): string {
  return `${NO_RESULT_REASON}: ${problem}`;
}
/** Total updateTicket attempts before finalize gives up. */
export const FINALIZE_ATTEMPTS = 3;
const LIMIT_RELEASE_REASON = 'Claude usage limit reached; returning to Ready';
const MAX_REFUSAL_CHARS = 300;
const REVIEW_RESOLUTION = { owner: 'agent', action: 'Leon reviews' };
/** BULLPEN-163: merged work that is not live yet; the release job ships it and closes the ticket (src/release/). */
export const AWAITING_RELEASE_ACTION = 'ships with next self-deploy';
const AWAITING_RELEASE_RESOLUTION = { owner: 'agent', action: AWAITING_RELEASE_ACTION };
const USER_STEPS_ACTION = 'Do the numbered steps in user_action, then move the ticket back to Ready';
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
  [RELEASE_STOP_OUTCOME]: 'released',
  healing_blocked: 'blocked',
};

/**
 * `acceptsCause`: only the self-deploy project may name a blocker cause or Kevin's steps (BULLPEN-163); elsewhere the
 * cause is verification and the steps are appended to the reason for Leon.
 */
export function decisionFromResult(result: CoordinatorResult | undefined, acceptsCause: boolean, configChange?: ConfigChangeWait): Decision {
  if (result === undefined) return { kind: 'blocked', reason: NO_RESULT_REASON };
  if (result.status === 'done') return { kind: 'done', result };
  const reason = result.blocker_reason ?? result.summary;
  const retro = result.retro === undefined ? {} : { retro: result.retro };
  // BULLPEN-216: any project's deploy may wait on Keg's change request; Bullpen checks the request before it links it.
  if (configChange !== undefined) return { kind: 'blocked', reason, configChange, fromCoordinator: true, ...retro };
  const userAction = result.user_action;
  if (!acceptsCause) {
    const withSteps = userAction === undefined ? reason : `${reason}\n\nSteps for Kevin:\n${userAction}`;
    return { kind: 'blocked', reason: withSteps, fromCoordinator: true, ...retro };
  }
  if (userAction !== undefined) return { kind: 'blocked', reason, cause: 'user_input', userAction, fromCoordinator: true, ...retro };
  if (result.blocker_cause === undefined) return { kind: 'blocked', reason, fromCoordinator: true, ...retro };
  const mergedCommit = result.blocker_cause === AWAITING_RELEASE_CAUSE ? mergedCommitOf(result) : undefined;
  return { kind: 'blocked', reason, cause: result.blocker_cause, ...(mergedCommit === undefined ? {} : { mergedCommit }), fromCoordinator: true, ...retro };
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/** The full commit a run says waits only for its release; undefined when it also left something for Kevin, or something unreadable. */
function mergedCommitOf(result: CoordinatorResult): string | undefined {
  if ([result.proposal, result.choice, result.partly_unread].some((left) => left !== undefined)) return undefined;
  const commit = result.evidence.commit?.trim().toLowerCase();
  return commit !== undefined && FULL_SHA.test(commit) ? commit : undefined;
}

/** history/flow.ts reads this wording to count the ticket as waiting for its release. */
function operatorReleaseAction(commit: string): string {
  return `Operator: prepare Manta plan for Workbench ${commit} and request Kevin's release approval`;
}

/** Who resolves a coordinator's block: Kevin with his steps, the release job for merged work, else Leon. */
function blockedResolution(decision: Extract<Decision, { kind: 'blocked' }>): Record<string, unknown> {
  if (decision.releaseCommit !== undefined) return { owner: 'external_party', action: operatorReleaseAction(decision.releaseCommit) };
  if (decision.userAction !== undefined) return { owner: 'user', action: USER_STEPS_ACTION, user_action: decision.userAction };
  if (decision.cause === AWAITING_RELEASE_CAUSE) return AWAITING_RELEASE_RESOLUTION;
  return REVIEW_RESOLUTION;
}

function setupFailureReason(message: string, outage?: OutageService): string {
  const reason = `Bullpen could not start the coordinator: ${message}`;
  // The outage marker leads, so a long setup error cannot cut it off and hide the retry from outage-retry.ts.
  return outage === undefined ? reason : `${outageReason(outage)}. ${reason}`;
}

function healingBlockReason(reason: string): string {
  return `Bullpen's self-check stopped retrying: ${reason}`;
}

function requeueReason(reason: string): string {
  return `Bullpen's self-check ended the run and returned the ticket to Ready: ${reason}`;
}

/** Workbench's size limit for a finished wait's proof. */
const MAX_PROOF_CHARS = 4000;

/** BULLPEN-427: the summary from its `## Proof` line on, or undefined when it has none or it is too long to send whole. */
export function finishedProof(summary: string): string | undefined {
  const start = /^## Proof[ \t]*$/m.exec(summary)?.index;
  if (start === undefined) return undefined;
  const proof = summary.slice(start).trim();
  return proof.length > MAX_PROOF_CHARS ? undefined : proof;
}

const PROOF_LINE = /^(?:## Proof|change:|slop:|tests:|red\/green:|ui:|live:|not verified:)/;
const NOTHING_UNVERIFIED = /^not verified:\s*n\/a(?::\s*nothing outstanding)?\s*$/;

/**
 * Covers only what Workbench cannot judge: whether the run says something is left unverified. Before it closes a
 * finished_live wait, Workbench itself requires every proof line, a passing tests command, the released commit on the
 * change line and a healthy delivery for anything live (workbench/verified_done.py, store.py _close_problems).
 * Anything but plain proof lines, with one "not verified" that says nothing is, keeps a check open.
 */
function hasOpenCheck(proof: string): boolean {
  const lines = proof.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  const unverified = lines.filter((line) => /not\W*verified/i.test(line));
  return !lines.every((line) => PROOF_LINE.test(line)) || unverified.length !== 1 || !NOTHING_UNVERIFIED.test(unverified[0] ?? '');
}

/**
 * BULLPEN-427: finished work that waits only for its release. Workbench closes the ticket with its proof once the commit
 * is live, instead of returning it to Ready to be run again. Only agent-owned waits are closed this way.
 */
function finishedWaitPatch(ticket: WorkbenchTicket, reason: string, commit: string, proof: string): Record<string, unknown> {
  // Anything the proof leaves unverified keeps a check open: Workbench then sends the ticket to review, not done.
  const condition = { kind: 'finished_live', project: ticket.projectId, commit, proof, open_check: hasOpenCheck(proof) };
  return blockedPatch('verification', reason, { owner: 'agent', action: operatorReleaseAction(commit), condition });
}

/**
 * BULLPEN-427: Bullpen's own merged work, parked on its commit. Workbench returns an agent-owned block with no condition
 * to Ready after 24 hours, which ran finished tickets again every day. The action stays the release job's, which closes
 * the ticket itself with Keg's proof (src/release/close.ts). `open_check` is always true: a ticket the job may not close
 * goes to review once the commit is live, and Workbench never closes it on this wait.
 */
function mergedWaitPatch(ticket: WorkbenchTicket, reason: string, commit: string): Record<string, unknown> {
  const proof = `## Proof\nchange: ${commit} on main, pushed to origin/main\nnot verified: the live release; Bullpen's release job had not closed the ticket when the commit went live`;
  const condition = { kind: 'finished_live', project: ticket.projectId, commit, proof, open_check: true };
  return blockedPatch(AWAITING_RELEASE_CAUSE, reason, { ...AWAITING_RELEASE_RESOLUTION, condition });
}

/** The patch of a wait Workbench ends by itself when the commit is live; undefined when the decision is none. */
function liveWaitPatchOf(decision: Decision): PatchOf | undefined {
  if (decision.kind !== 'blocked') return undefined;
  const { reason, releaseWait, releaseCommit, releaseProof } = decision;
  if (releaseWait !== undefined) return (ticket) => mergedWaitPatch(ticket, reason, releaseWait);
  if (releaseCommit === undefined || releaseProof === undefined) return undefined;
  return (ticket) => finishedWaitPatch(ticket, reason, releaseCommit, releaseProof);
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
  if (decision.kind === 'setup_failed') return blockedPatch('access_environment', setupFailureReason(decision.message, decision.outage));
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

/** A PATCH built from the ticket as it reads now (BULLPEN-216: its depends_on). */
type PatchOf = (ticket: WorkbenchTicket) => Record<string, unknown>;

/** Re-reads the version and PATCHes, up to FINALIZE_ATTEMPTS times on retryable errors; throws the last error. */
async function updateWithRetry(target: FinalizeTarget, patch: Record<string, unknown> | PatchOf): Promise<void> {
  const { wb, ticketId, claimToken } = target;
  const patchOf: PatchOf = typeof patch === 'function' ? patch : () => patch;
  const safePatchOf = (ticket: WorkbenchTicket): Record<string, unknown> => redactDeep(patchOf(ticket), target.redact) as Record<string, unknown>;
  for (let attempt = 1; ; attempt += 1) {
    // Re-read the version every time: heartbeats or humans may have bumped it.
    const failure = await updateOnce(wb, ticketId, safePatchOf, claimToken);
    if (failure === undefined) return;
    if (attempt >= FINALIZE_ATTEMPTS || !isRetryable(failure.error)) throw failure.error;
    await sleep(target.retryDelayMs * attempt);
  }
}

/** One re-read and PATCH; the thrown error, or undefined when it went through. */
async function updateOnce(wb: FinalizeTarget['wb'], ticketId: string, patchOf: PatchOf, claimToken: string | undefined): Promise<{ error: unknown } | undefined> {
  try {
    const ticket = await wb.getTicket(ticketId);
    await wb.updateTicket(ticketId, ticket.version, patchOf(ticket), claimToken);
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

const STEPS_QUESTION_OPTIONS = ['Steps done: move the ticket back to Ready', 'Not doing these steps'];
const STEPS_QUESTION_CHARS = 2000;

/** The numbered steps as Kevin's hands_on question. */
function stepsQuestion(decision: { reason: string; userAction: string }): KevinQuestion {
  return {
    what: 'Do the numbered steps the run listed for this ticket',
    why: decision.userAction.slice(0, STEPS_QUESTION_CHARS),
    recommendation: 'Do the steps, then tap the first option: the ticket cannot finish without them',
    kind: 'hands_on',
    options: STEPS_QUESTION_OPTIONS,
  };
}

/**
 * Files the steps as a question under the claim. True when Workbench filed it (it then holds the ticket on Kevin's
 * question). False when the filing was refused or failed: the caller blocks the ticket as before, which ends the claim.
 */
/** Undefined when the question was filed; otherwise the redacted refusal, so the fallback blocker records why. */
async function fileStepsQuestion(target: FinalizeTarget, questions: WorkbenchQuestionClient, claimToken: string, decision: { reason: string; userAction: string }): Promise<string | undefined> {
  // Redacted before the question is cut to size, so a secret straddling the cut is never sent.
  const safe = { reason: target.redact(decision.reason), userAction: target.redact(decision.userAction) };
  try {
    await questions.fileQuestion(target.ticketId, claimToken, stepsQuestion(safe));
    return undefined;
  } catch (error) {
    return target.redact(error instanceof Error ? error.message : String(error)).slice(0, MAX_REFUSAL_CHARS);
  }
}

async function releaseWithRetry(target: FinalizeTarget, claimToken: string, reason: string): Promise<void> {
  for (let attempt = 1; attempt < FINALIZE_ATTEMPTS; attempt += 1) {
    if (await releasedOrRetryable(target, claimToken, reason)) return;
    await sleep(target.retryDelayMs * attempt);
  }
  await target.wb.release(target.ticketId, claimToken, reason);
}

async function releasedOrRetryable(target: FinalizeTarget, claimToken: string, reason: string): Promise<boolean> {
  try {
    await target.wb.release(target.ticketId, claimToken, reason);
    return true;
  } catch (error) {
    if (!isRetryable(error)) throw error;
    return false;
  }
}

/** Writes the decision to Workbench; throws when the write ultimately fails. lost_claim and shutdown never touch Workbench. */
export async function applyDecisionToWorkbench(target: FinalizeTarget, decision: Decision): Promise<void> {
  if (decision.kind === 'blocked' && decision.userAction !== undefined && decision.configChange === undefined && decision.releaseCommit === undefined && target.questions !== undefined && target.claimToken !== undefined) {
    const refusal = await fileStepsQuestion(target, target.questions, target.claimToken, { reason: decision.reason, userAction: decision.userAction });
    if (refusal === undefined) return;
    await applyDecisionToWorkbenchFallback(target, { ...decision, reason: `${decision.reason} Filing the steps as a question was refused: ${refusal}` });
    return;
  }
  await applyDecisionToWorkbenchFallback(target, decision);
}

/** True when the finished_live wait was written; false when there is none to write or Workbench refused it. */
async function wroteFinishedWait(target: FinalizeTarget, decision: Decision): Promise<boolean> {
  const patch = liveWaitPatchOf(decision);
  if (patch === undefined) return false;
  try {
    await updateWithRetry(target, patch);
    return true;
  } catch (error) {
    // A Workbench that refuses the condition must not leave the ticket claimed: the plain wait follows.
    if (!(error instanceof WorkbenchError) || isRetryable(error)) throw error;
    console.warn(`${target.ticketId}: Workbench refused the finished_live wait, writing the plain wait instead: ${target.redact(error.message)}`);
    return false;
  }
}

async function applyDecisionToWorkbenchFallback(target: FinalizeTarget, decision: Decision): Promise<void> {
  if (await wroteFinishedWait(target, decision)) return;
  if (decision.kind === 'blocked' && decision.configChange !== undefined) {
    const wait = decision.configChange;
    const requestStatus = await requestStatusOf(target, wait.request);
    const withdraw = target.withdrawReason !== undefined ? { reason: target.withdrawReason } : {};
    await updateWithRetry(target, (ticket) => ({ ...configChangePatch(ticket, wait, requestStatus, decision.reason), ...withdraw }));
    return;
  }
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
  if (decision.kind === RELEASE_STOP_OUTCOME && target.claimToken !== undefined) await releaseWithRetry(target, target.claimToken, target.redact(decision.reason));
  if (decision.kind === 'requeued' && target.claimToken !== undefined) await target.wb.release(target.ticketId, target.claimToken, target.redact(requeueReason(decision.reason)));
}

/**
 * The change request's Workbench status, or undefined when it cannot be read (then it is named, never linked). A
 * transient error (unreachable, 5xx) is retried like the PATCH, so a passing glitch does not leave the wait unlinked.
 */
async function requestStatusOf(target: FinalizeTarget, request: string): Promise<string | undefined> {
  for (let attempt = 1; ; attempt += 1) {
    const read = await requestReadOnce(target.wb, request);
    if (!('error' in read)) return read.status;
    if (attempt >= FINALIZE_ATTEMPTS || !isRetryable(read.error)) return undefined;
    await sleep(target.retryDelayMs * attempt);
  }
}

/** One read of the change request: its status, or the error Workbench threw. */
async function requestReadOnce(wb: WorkbenchClient, request: string): Promise<{ status: string } | { error: unknown }> {
  try {
    return { status: (await wb.getTicket(request)).status };
  } catch (error) {
    return { error };
  }
}

/** The event that records the decision in the log, if any. */
export function outcomeEventFor(decision: Decision): { kind: EventKind; payload: Record<string, unknown> } | undefined {
  if (decision.kind === 'done') return { kind: 'done', payload: { summary: decision.result.summary, evidence: decision.result.evidence } };
  if (decision.kind === 'blocked' && decision.configChange !== undefined) return { kind: 'blocked', payload: { reason: decision.reason, ...configChangeEventFields(decision.configChange) } };
  if (decision.kind === 'blocked') return { kind: 'blocked', payload: decision.cause === undefined ? { reason: decision.reason } : { reason: decision.reason, cause: decision.cause } };
  if (decision.kind === 'setup_failed') return { kind: 'blocked', payload: { reason: setupFailureReason(decision.message, decision.outage) } };
  if (decision.kind === 'timed_out') return { kind: 'blocked', payload: { reason: decision.reason } };
  if (decision.kind === 'healing_blocked') return { kind: 'blocked', payload: { reason: healingBlockReason(decision.reason) } };
  if (decision.kind === 'limit_hit') return { kind: 'usage_pause', payload: { resetsAt: decision.resetsAt ?? null } };
  if (decision.kind === 'lost_claim') return { kind: 'error', payload: { message: 'Workbench lease lost; coordinator killed' } };
  return undefined;
}
