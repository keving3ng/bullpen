import { isDeepStrictEqual } from 'node:util';
import { WorkbenchError } from '../clients/workbench.js';
import type { TicketState, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { EventKind } from '../store/events.js';
import { outageReason } from '../outage-retry.js';
import type { OutageService } from '../outage-retry.js';
import type { BlockerCause, CoordinatorResult, HandoffNote, ResultsWait, Retro } from './result.js';
import { sleep } from '../async.js';
import { HANDOFF_ACTION, isKevinsBlocker, KEVIN_ACTION, recordKevinHold, staysStoppedBlocker, STOP_ACTION } from '../kevin-hold.js';
import type { BlockerWriter } from '../kevin-hold.js';
import { offKevinListField, withdrawnBecause } from '../off-kevin-list.js';
import type { OffKevinList } from '../off-kevin-list.js';
import { isRecord } from '../errors.js';
import { redactDeep } from '../store/redact.js';
import { parsedJson } from '../store/run-state.js';
import { cancelledConfigPatch, CANCELLED_REQUEST, configChangeEventFields, configChangePatch, EXTERNAL_SYSTEM_CAUSE } from './config-change.js';
import { withProofBlock } from './proof-block.js';
import type { ProofLines } from './proof-block.js';
import type { KevinQuestion } from '../blockers/format.js';
import type { WorkbenchQuestionClient } from '../clients/workbench.js';
import type { ConfigChangeWait } from './config-change.js';
import { RELEASE_STOP_OUTCOME } from '../run-outcomes.js';
import { DEPLOY_RETRY_ACTION, deployPendingOf } from './deploy-retry.js';
import type { DeployPending } from './deploy-retry.js';
import { CLAIMLESS_STOP_STATUSES } from '../workbench-contract.js';
import { isSecurityTicket, secondAgentBlocker, secondAgentReason, secondCheckBlocker, waitsForSecondAgent } from '../second-agent.js';

export type Termination =
  | { kind: 'lost_claim' }
  | { kind: 'stopped'; reason: string; byKevin?: boolean }
  | { kind: 'shutdown' }
  | { kind: 'timed_out'; reason: string }
  | { kind: 'requeued'; reason: string }
  | { kind: typeof RELEASE_STOP_OUTCOME; reason: string }
  | { kind: 'healing_blocked'; reason: string };

export type Decision =
  | { kind: 'done'; result: CoordinatorResult; testsFailed?: true }
  | { kind: 'blocked'; reason: string; cause?: BlockerCause; releaseCommit?: string; releaseProof?: string; mergedCommit?: string; releaseWait?: string; testsFailed?: true; pushConfirmed?: true; alreadyLive?: true; fromCoordinator?: true; retro?: Retro; userAction?: string; configChange?: ConfigChangeWait; waitsOn?: readonly string[]; deployPending?: DeployPending; deployRetry?: DeployPending; resultsWait?: ResultsWait; handoff?: HandoffNote & { reason: string }; handedOff?: true; secondAgent?: { result?: CoordinatorResult }; secondCheck?: true; heldResult?: CoordinatorResult }
  | { kind: 'limit_hit'; resetsAt: number | undefined }
  | { kind: 'setup_failed'; message: string; outage?: OutageService }
  | Termination;

export interface FinalizeTarget {
  wb: WorkbenchClient;
  ticketId: string;
  claimToken: string | undefined;
  redact: (text: string) => string;
  retryDelayMs: number;
  retroactiveReason?: string;
  questions?: WorkbenchQuestionClient;
  withdrawReason?: string;
  offKevinList?: OffKevinList | undefined;
}

export const NO_RESULT_REASON = 'coordinator produced no valid result';
export function noResultReason(problem: string): string {
  return `${NO_RESULT_REASON}: ${problem}`;
}
export const FINALIZE_ATTEMPTS = 3;
const LIMIT_RELEASE_REASON = 'Claude usage limit reached; returning to Ready';
const MAX_REFUSAL_CHARS = 300;
const EVIDENCE_MARK = '\n\nEvidence: ';
const REVIEW_RESOLUTION = { owner: 'agent', action: 'Leon reviews' };
export const AWAITING_RELEASE_ACTION = 'ships with next self-deploy';
const AWAITING_RELEASE_RESOLUTION = { owner: 'agent', action: AWAITING_RELEASE_ACTION };
const AWAITING_RELEASE_CAUSE: BlockerCause = 'release';
const CLAIMED_RELEASE_CAUSE: BlockerCause = 'dependency';
const PREREQUISITE_CAUSE: BlockerCause = 'dependency';
const PREREQUISITE_ACTION = 'Bullpen moves the ticket back to Ready when its prerequisites are done';
const DEFAULT_BLOCKED_CAUSE: BlockerCause = 'verification';
const WAITING_STATUS = 'waiting_for_results';
export const RESULTS_WAIT_CAUSE = 'results';
const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;
const HTTP_SERVER_ERROR_MIN = 500;
const STATUS_UNREACHABLE = 0;

type BlockedDecision = Extract<Decision, { kind: 'blocked' }>;
type DoneDecision = Extract<Decision, { kind: 'done' }>;

function saysRelease(cause: BlockerCause | undefined): boolean {
  return cause === AWAITING_RELEASE_CAUSE || cause === CLAIMED_RELEASE_CAUSE;
}

function mergeVerified(decision: BlockedDecision): boolean {
  return decision.releaseWait !== undefined || decision.pushConfirmed === true;
}

function blockerCauseOf(decision: BlockedDecision): BlockerCause | undefined {
  return mergeVerified(decision) ? AWAITING_RELEASE_CAUSE : decision.cause;
}

export function isReleaseWaitEvent(payload: Record<string, unknown>): boolean {
  return payload['shipsOnRelease'] === true;
}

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

export function decisionFromResult(result: CoordinatorResult | undefined, acceptsCause: boolean, configChange?: ConfigChangeWait): Decision {
  const decision = decisionWithoutHandoff(result, acceptsCause, configChange);
  if (decision.kind !== 'blocked' || result?.handoff === undefined || !mayHandOff(result, decision)) return decision;
  const steps = result.user_action === undefined ? [] : [`Steps the run listed: ${result.user_action}`];
  return { ...decision, handoff: { ...result.handoff, done: [...(result.handoff.done ?? []), ...steps], reason: result.blocker_reason ?? result.summary } };
}

function mayHandOff(result: CoordinatorResult, decision: Extract<Decision, { kind: 'blocked' }>): boolean {
  const waits = [decision.configChange, decision.resultsWait, result.deploy_failure, result.choice].some((wait) => wait !== undefined);
  return !waits && !saysRelease(result.blocker_cause);
}

export function handedOffDecision(decision: Extract<Decision, { kind: 'blocked' }>, reason: string): Decision {
  const { handoff: _marked, userAction: _inBrief, ...rest } = decision;
  return { ...rest, reason, handedOff: true };
}

function decisionWithoutHandoff(result: CoordinatorResult | undefined, acceptsCause: boolean, configChange?: ConfigChangeWait): Decision {
  if (result === undefined) return { kind: 'blocked', reason: NO_RESULT_REASON };
  if (result.status === 'done') return { kind: 'done', result };
  const reason = result.blocker_reason ?? result.summary;
  const retro = result.retro === undefined ? {} : { retro: result.retro };
  if (configChange !== undefined) return { kind: 'blocked', reason, configChange, fromCoordinator: true, ...retro };
  const userAction = result.user_action;
  const resultsWait = resultsWaitOf(result);
  if (resultsWait !== undefined) return { kind: 'blocked', reason, resultsWait, fromCoordinator: true, ...retro };
  const pending = userAction === undefined ? deployPendingFrom(result) : undefined;
  const deploy = pending === undefined ? {} : { deployPending: pending };
  if (!acceptsCause) {
    return { kind: 'blocked', reason: withSteps(reason, userAction), fromCoordinator: true, ...deploy, ...retro };
  }
  if (userAction !== undefined) return { kind: 'blocked', reason, cause: 'user_input', userAction, fromCoordinator: true, ...retro };
  if (result.blocker_cause === undefined) return { kind: 'blocked', reason, fromCoordinator: true, ...deploy, ...retro };
  const waitsForRelease = saysRelease(result.blocker_cause);
  const cause = waitsForRelease ? CLAIMED_RELEASE_CAUSE : result.blocker_cause;
  const mergedCommit = waitsForRelease ? mergedCommitOf(result) : undefined;
  return { kind: 'blocked', reason, cause, ...(mergedCommit === undefined ? {} : { mergedCommit }), fromCoordinator: true, ...deploy, ...retro };
}

const COMMIT_ID = /^[0-9a-f]{7,40}$/;

function withSteps(reason: string, userAction: string | undefined): string {
  return userAction === undefined ? reason : `${reason}\n\nSteps for Kevin:\n${userAction}`;
}

function hasOtherWorkLeft(result: CoordinatorResult): boolean {
  const proposal = result.proposal?.overtaken === undefined ? result.proposal : undefined;
  return [proposal, result.choice, result.partly_unread].some((left) => left !== undefined);
}

function resultsWaitOf(result: CoordinatorResult): ResultsWait | undefined {
  if (result.user_action !== undefined || result.blocker_cause === 'user_input' || saysRelease(result.blocker_cause)) return undefined;
  return result.deploy_failure !== undefined || hasOtherWorkLeft(result) ? undefined : result.waiting;
}

function resultsWaitPatch(reason: string, { check_after, metric, closes_when }: ResultsWait): Record<string, unknown> {
  const waiting = { check_after, reason, metric, ...(closes_when === undefined ? {} : { closes_when }) };
  return { status: WAITING_STATUS, waiting };
}

function deployPendingFrom(result: CoordinatorResult): DeployPending | undefined {
  return result.blocker_cause === 'user_input' || hasOtherWorkLeft(result) ? undefined : deployPendingOf(result.deploy_failure);
}

function mergedCommitOf(result: CoordinatorResult): string | undefined {
  if (hasOtherWorkLeft(result)) return undefined;
  const commit = result.evidence.commit?.trim().toLowerCase();
  return commit !== undefined && COMMIT_ID.test(commit) ? commit : undefined;
}

function operatorReleaseAction(commit: string): string {
  return `Operator: release Workbench ${commit} through Manta once its tests and an independent review pass, then record the live release with record_live_release, covering every commit in this release that a blocked ticket waits on; ask Kevin first if it changes logins, secrets, access or approval rules, or deletes data`;
}

function blockedResolution(decision: Extract<Decision, { kind: 'blocked' }>): Record<string, unknown> {
  if (decision.releaseCommit !== undefined) return { owner: 'external_party', action: operatorReleaseAction(decision.releaseCommit) };
  if (saysRelease(blockerCauseOf(decision))) return AWAITING_RELEASE_RESOLUTION;
  return REVIEW_RESOLUTION;
}

function setupFailureReason(message: string, outage?: OutageService): string {
  const reason = `Bullpen could not start the coordinator: ${message}`;
  return outage === undefined ? reason : `${outageReason(outage)}. ${reason}`;
}

function healingBlockReason(reason: string): string {
  return `Bullpen's self-check stopped retrying: ${reason}`;
}

function requeueReason(reason: string): string {
  return `Bullpen's self-check ended the run and returned the ticket to Ready: ${reason}`;
}

const MAX_PROOF_CHARS = 4000;

export function finishedProof(summary: string): string | undefined {
  const start = /^## Proof[ \t]*$/m.exec(summary)?.index;
  if (start === undefined) return undefined;
  const proof = summary.slice(start).trim();
  return proof.length > MAX_PROOF_CHARS ? undefined : proof;
}

const PROOF_LINE = /^(?:## Proof|change:|slop:|tests:|red\/green:|ui:|live:|not verified:)/;
const NOTHING_UNVERIFIED = /^not verified:\s*n\/a(?::\s*nothing outstanding)?\s*$/;

function hasOpenCheck(proof: string): boolean {
  const lines = proof.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  const unverified = lines.filter((line) => /not\W*verified/i.test(line));
  return !lines.every((line) => PROOF_LINE.test(line)) || unverified.length !== 1 || !NOTHING_UNVERIFIED.test(unverified[0] ?? '');
}

function finishedWaitPatch(ticket: WorkbenchTicket, reason: string, commit: string, proof: string): Record<string, unknown> {
  const condition = { kind: 'finished_live', project: ticket.projectId, commit, proof, open_check: hasOpenCheck(proof) };
  return blockedPatch('verification', reason, { owner: 'agent', action: operatorReleaseAction(commit), condition });
}

function mergedWaitPatch(ticket: WorkbenchTicket, reason: string, commit: string): Record<string, unknown> {
  const proof = `## Proof\nchange: ${commit} on main, pushed to origin/main\nnot verified: the live release; Bullpen's release job had not closed the ticket when the commit went live`;
  const condition = { kind: 'finished_live', project: ticket.projectId, commit, proof, open_check: true };
  return blockedPatch(AWAITING_RELEASE_CAUSE, reason, { ...AWAITING_RELEASE_RESOLUTION, condition });
}

function prerequisitePatch(ticket: WorkbenchTicket, reason: string, waitsOn: readonly string[]): Record<string, unknown> {
  const resolution = { owner: 'agent', action: PREREQUISITE_ACTION, task_id: waitsOn[0] };
  return { ...blockedPatch(PREREQUISITE_CAUSE, reason, resolution), depends_on: [...new Set([...(ticket.dependsOn ?? []), ...waitsOn])] };
}

function waitPatchOf(decision: Decision): PatchOf | undefined {
  if (decision.kind !== 'blocked') return undefined;
  const { reason, releaseWait, releaseCommit, releaseProof, resultsWait } = decision;
  if (resultsWait !== undefined) return () => resultsWaitPatch(reason, resultsWait);
  if (decision.testsFailed === true) return undefined;
  if (releaseWait !== undefined) return (ticket) => mergedWaitPatch(ticket, reason, releaseWait);
  if (releaseCommit === undefined || releaseProof === undefined) return undefined;
  return (ticket) => finishedWaitPatch(ticket, reason, releaseCommit, releaseProof);
}

const UNREPORTED = 'n/a: not reported by the run';

function reported(label: string, value: string | undefined): string | undefined {
  const flat = value?.replace(/\s+/g, ' ').trim();
  return flat === undefined || flat === '' ? undefined : `${label} ${flat}`;
}

function proofFromEvidence({ evidence }: CoordinatorResult): ProofLines {
  const live = [reported('release', evidence.release_id), reported('health', evidence.health), reported('at', evidence.url)].filter((part) => part !== undefined);
  return {
    change: reported('commit', evidence.commit) ?? UNREPORTED,
    slop: UNREPORTED,
    tests: UNREPORTED,
    'red/green': UNREPORTED,
    ui: UNREPORTED,
    live: live.length === 0 ? UNREPORTED : live.join(', '),
    'not verified': 'Bullpen filled the missing Proof lines from the run evidence and checked none of them',
  };
}

function evidenceTail(result: CoordinatorResult): string {
  return `${EVIDENCE_MARK}${JSON.stringify(result.evidence)}`;
}

function formatDoneResult(result: CoordinatorResult): string {
  return `${withProofBlock(result.summary, proofFromEvidence(result))}${evidenceTail(result)}`;
}

function holdsDoneResult(stored: string, result: CoordinatorResult, redact: (text: string) => string): boolean {
  const written = [formatDoneResult(result), `${result.summary}${evidenceTail(result)}`];
  return written.some((text) => isDeepStrictEqual(doneResultParts(stored), doneResultParts(redact(text))));
}

function doneResultParts(text: string): unknown[] {
  const at = text.lastIndexOf(EVIDENCE_MARK);
  if (at < 0) return [text];
  const evidence = text.slice(at + EVIDENCE_MARK.length);
  return [text.slice(0, at), parsedJson(evidence) ?? evidence];
}

function awaitingSecondAgent({ result, testsFailed }: DoneDecision): BlockedDecision {
  const retro = result.retro === undefined ? {} : { retro: result.retro };
  return { kind: 'blocked', cause: 'verification', reason: secondAgentReason(result.evidence.commit, testsFailed === true), secondAgent: { result }, ...retro };
}

function isParkedForSecondAgent(state: TicketState): boolean {
  return state.ticket.status === 'blocked' && waitsForSecondAgent(state.blocker);
}

function asSecondAgentWait(decision: Decision): Decision {
  if (decision.kind === 'done') return awaitingSecondAgent(decision);
  if (decision.kind !== 'blocked' || decision.heldResult === undefined || decision.secondAgent !== undefined) return decision;
  const { heldResult } = decision;
  return { ...decision, reason: `${secondAgentReason(heldResult.evidence.commit, false)}\n${decision.reason}`, secondAgent: { result: heldResult } };
}

export function asHeldBy(state: TicketState, decision: Decision): Decision {
  return isParkedForSecondAgent(state) ? asSecondAgentWait(decision) : decision;
}

export function ticketHolds(state: TicketState, decision: Decision, redact: (text: string) => string): boolean {
  if (decision.kind === 'done') {
    const ended = state.ticket.status === 'done' || isParkedForSecondAgent(state);
    return ended && state.result !== undefined && holdsDoneResult(state.result, decision.result, redact);
  }
  if (decision.kind !== 'blocked') return false;
  const held = asHeldBy(state, decision);
  if (held.kind === 'blocked' && held !== decision) return state.blocker?.reason === redact(held.reason);
  if (decision.resultsWait !== undefined && state.ticket.status === WAITING_STATUS) return true;
  return state.ticket.status === 'blocked' && state.blocker?.reason === redact(withSteps(decision.reason, decision.userAction));
}

function blockedPatch(cause: string, reason: string, resolution: Record<string, unknown> = REVIEW_RESOLUTION): Record<string, unknown> {
  return { status: 'blocked', blocker: { cause, reason, resolution } };
}

function secondAgentPatch(reason: string, result: CoordinatorResult | undefined): Record<string, unknown> {
  const kept = result === undefined ? {} : { result: formatDoneResult(result) };
  return { status: 'blocked', blocker: secondAgentBlocker(reason, new Date()), ...kept };
}

export function secondAgentPatchOf(decision: Decision): Record<string, unknown> {
  const wait = asSecondAgentWait(decision);
  if (wait.kind !== 'blocked' || wait.secondAgent === undefined) throw new Error('only finished work can wait for a second agent');
  return secondAgentPatch(wait.reason, wait.secondAgent.result);
}

function ticketPatchFor(decision: Decision): Record<string, unknown> | undefined {
  if (decision.kind === 'done') return { status: 'done', blocker: null, result: formatDoneResult(decision.result) };
  if (decision.kind === 'blocked' && decision.secondAgent !== undefined) return secondAgentPatch(decision.reason, decision.secondAgent.result);
  if (decision.kind === 'blocked' && decision.secondCheck === true) return { status: 'blocked', blocker: secondCheckBlocker(decision.reason, new Date()) };
  if (decision.kind === 'blocked' && decision.deployRetry !== undefined) return blockedPatch(EXTERNAL_SYSTEM_CAUSE, decision.reason, { owner: 'agent', action: DEPLOY_RETRY_ACTION });
  if (decision.kind === 'blocked' && decision.handedOff === true) return { status: 'blocked', blocker: staysStoppedBlocker(decision.reason, new Date(), HANDOFF_ACTION) };
  if (decision.kind === 'blocked') return blockedPatch(blockerCauseOf(decision) ?? DEFAULT_BLOCKED_CAUSE, withSteps(decision.reason, decision.userAction), blockedResolution(decision));
  if (decision.kind === 'setup_failed') return blockedPatch('access_environment', setupFailureReason(decision.message, decision.outage));
  if (decision.kind === 'timed_out') return blockedPatch('resource', decision.reason);
  if (decision.kind === 'healing_blocked') return blockedPatch('resource', healingBlockReason(decision.reason));
  return undefined;
}

function isRetryable(error: unknown): boolean {
  if (!(error instanceof WorkbenchError)) return false;
  return error.status === HTTP_CONFLICT || error.status === STATUS_UNREACHABLE || error.status >= HTTP_SERVER_ERROR_MIN;
}

type PatchOf = (ticket: WorkbenchTicket) => Record<string, unknown>;

function staysWithKevin(patch: Record<string, unknown>): boolean {
  const blocker = patch['blocker'];
  const resolution = isRecord(blocker) ? blocker['resolution'] : undefined;
  if (!isRecord(resolution)) return false;
  return isKevinsBlocker({ resolutionOwner: String(resolution['owner']), resolutionAction: String(resolution['action']) });
}

function withLift(patch: Record<string, unknown>, reason: OffKevinList | undefined): Record<string, unknown> {
  return staysWithKevin(patch) ? patch : { ...patch, ...offKevinListField(reason) };
}

async function updateWithRetry(target: FinalizeTarget, patch: Record<string, unknown> | PatchOf): Promise<void> {
  const { wb, ticketId, claimToken } = target;
  const patchOf: PatchOf = typeof patch === 'function' ? patch : () => patch;
  const safePatchOf = (ticket: WorkbenchTicket): Record<string, unknown> => redactDeep(withLift(patchOf(ticket), target.offKevinList), target.redact) as Record<string, unknown>;
  for (let attempt = 1; ; attempt += 1) {
    const failure = await updateOnce(wb, ticketId, safePatchOf, claimToken);
    if (failure === undefined) return;
    if (attempt >= FINALIZE_ATTEMPTS || !isRetryable(failure.error)) throw failure.error;
    await sleep(target.retryDelayMs * attempt);
  }
}

async function updateOnce(wb: FinalizeTarget['wb'], ticketId: string, patchOf: PatchOf, claimToken: string | undefined): Promise<{ error: unknown } | undefined> {
  try {
    const ticket = await wb.getTicket(ticketId);
    await wb.updateTicket(ticketId, ticket.version, patchOf(ticket), claimToken);
    return undefined;
  } catch (error) {
    return { error };
  }
}

function stoppedReason(target: FinalizeTarget, reason: string): string {
  return target.redact(`Run stopped: ${reason}`);
}

async function writeStopped(target: FinalizeTarget, stopped: string, byKevin: boolean, write: BlockerWriter): Promise<void> {
  if (!byKevin) {
    await write(staysStoppedBlocker(stopped, new Date()));
    return;
  }
  await recordKevinHold({ kevinHold: target.wb.kevinHold, write, ticketId: target.ticketId, reason: stopped, action: STOP_ACTION });
}

export async function blockUnclaimedStopped(target: FinalizeTarget, reason: string, byKevin: boolean): Promise<void> {
  const requireReady = (ticket: WorkbenchTicket): void => {
    if (ticket.status !== 'ready') throw new Error(`ticket ${target.ticketId} had already moved on to ${ticket.status}, so it was not blocked`);
  };
  requireReady(await target.wb.getTicket(target.ticketId));
  await writeStopped(target, stoppedReason(target, reason), byKevin, (blocker) => updateWithRetry(target, (ticket) => {
    requireReady(ticket);
    return { status: 'blocked', blocker };
  }));
}

async function blockStopped(target: FinalizeTarget, reason: string, byKevin: boolean): Promise<void> {
  const stopped = stoppedReason(target, reason);
  await writeStopped(target, stopped, byKevin, (blocker) => writeStoppedBlocker(target, reason, blocker));
}

async function writeStoppedBlocker(target: FinalizeTarget, reason: string, blocker: Record<string, unknown>): Promise<void> {
  const patch = { status: 'blocked', blocker };
  try {
    await updateWithRetry(target, patch);
  } catch (error) {
    if (target.claimToken === undefined) throw error;
    if (await releasedWithBlocker(target, target.claimToken, reason, blocker)) return;
    await updateWithRetry({ ...target, claimToken: undefined }, (ticket) => {
      if (ticket.claimActive === true || !CLAIMLESS_STOP_STATUSES.includes(ticket.status)) throw error;
      return ticket.status === WAITING_STATUS ? withLift(patch, withdrawnBecause(target, stoppedReason(target, reason))) : patch;
    });
  }
}

async function releasedWithBlocker(target: FinalizeTarget, claimToken: string, reason: string, blocker: Record<string, unknown>): Promise<boolean> {
  try {
    await target.wb.release(target.ticketId, claimToken, target.redact(reason), blocker);
    return true;
  } catch (error) {
    if (error instanceof WorkbenchError && error.status === HTTP_CONFLICT) return false;
    throw error;
  }
}

const STEPS_DONE_OPTION = 'Steps done: carry on with the ticket';
const STEPS_QUESTION_OPTIONS = [STEPS_DONE_OPTION, 'Not doing these steps'];
const STEPS_QUESTION_CHARS = 1000;
const STEPS_REASON_HEADING = '\n\nWhy it stopped: ';
const CUT_MARK = '… (cut)';
const MIN_CUT_REASON_CHARS = 100;

function stepsWhy(steps: string, reason: string): string | undefined {
  const head = `${steps}${STEPS_REASON_HEADING}`;
  const room = STEPS_QUESTION_CHARS - head.length;
  if (reason.length <= room) return `${head}${reason}`;
  return room < MIN_CUT_REASON_CHARS ? undefined : `${head}${reason.slice(0, room - CUT_MARK.length)}${CUT_MARK}`;
}

function stepsQuestion(why: string): KevinQuestion {
  return {
    what: 'Do the numbered steps the run listed for this ticket',
    why,
    recommendation: 'Do the steps, then tap the first option: the ticket cannot finish without them',
    kind: 'hands_on',
    options: STEPS_QUESTION_OPTIONS,
    proceeds: [STEPS_DONE_OPTION],
  };
}

async function fileStepsQuestion(target: FinalizeTarget, questions: WorkbenchQuestionClient, claimToken: string, why: string): Promise<string | undefined> {
  try {
    await questions.fileQuestion(target.ticketId, claimToken, stepsQuestion(why));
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

export async function applyDecisionToWorkbench(target: FinalizeTarget, decision: Decision): Promise<Decision> {
  if (decision.kind === 'blocked' && decision.userAction !== undefined && decision.configChange === undefined && decision.releaseCommit === undefined && target.questions !== undefined && target.claimToken !== undefined) {
    const why = stepsWhy(target.redact(decision.userAction), target.redact(decision.reason));
    if (why === undefined) return applyDecisionToWorkbenchFallback(target, decision);
    const refusal = await fileStepsQuestion(target, target.questions, target.claimToken, why);
    if (refusal === undefined) return decision;
    return applyDecisionToWorkbenchFallback(target, { ...decision, reason: `${decision.reason} Filing the steps as a question was refused: ${refusal}` });
  }
  return applyDecisionToWorkbenchFallback(target, decision);
}

async function wroteWait(target: FinalizeTarget, decision: Decision): Promise<boolean> {
  const patch = waitPatchOf(decision);
  if (patch === undefined) return false;
  try {
    await updateWithRetry(target, patch);
    return true;
  } catch (error) {
    if (!(error instanceof WorkbenchError) || isRetryable(error)) throw error;
    console.warn(`${target.ticketId}: Workbench refused the wait, writing a plain block instead: ${target.redact(error.message)}`);
    return false;
  }
}

function needsKevinsHands(decision: Decision): boolean {
  return decision.kind === 'blocked' && decision.userAction !== undefined && decision.releaseCommit === undefined && !saysRelease(decision.cause);
}

async function writeConfigWait(target: FinalizeTarget, wait: ConfigChangeWait, reason: string): Promise<void> {
  const requestStatus = await requestStatusOf(target, wait.request);
  const withdraw = target.withdrawReason !== undefined ? { reason: target.withdrawReason } : {};
  if (requestStatus === CANCELLED_REQUEST) await writeKevinSteps(target, { ...cancelledConfigPatch(wait, reason), ...withdraw });
  else await updateWithRetry(target, (ticket) => ({ ...configChangePatch(ticket, wait, requestStatus, reason), ...withdraw }));
}

async function writeKevinSteps(target: FinalizeTarget, patch: Record<string, unknown>): Promise<void> {
  const { reason } = patch['blocker'] as { reason: string };
  const write = (blocker: Record<string, unknown>): Promise<unknown> => updateWithRetry(target, { ...patch, blocker });
  await recordKevinHold({ kevinHold: target.wb.kevinHold, write, ticketId: target.ticketId, reason: target.redact(reason), action: KEVIN_ACTION });
}

function withoutResultsWait(decision: Decision): Decision {
  if (decision.kind !== 'blocked' || decision.resultsWait === undefined) return decision;
  const { resultsWait: _refused, ...plain } = decision;
  return plain;
}

function writeContext(target: FinalizeTarget, decision: Decision): Record<string, unknown> {
  if (decision.kind !== 'done') return target.withdrawReason === undefined ? {} : { reason: target.withdrawReason };
  if (target.claimToken !== undefined || target.retroactiveReason === undefined) return {};
  return { retroactive_reason: target.retroactiveReason };
}

async function writeFinished(target: FinalizeTarget, decision: Decision): Promise<Decision> {
  let written: Decision = decision;
  await updateWithRetry(target, (ticket) => {
    written = isSecurityTicket(ticket) ? asSecondAgentWait(decision) : decision;
    return { ...ticketPatchFor(written), ...writeContext(target, written) };
  });
  return written;
}

async function applyDecisionToWorkbenchFallback(target: FinalizeTarget, decision: Decision): Promise<Decision> {
  if (decision.kind === 'done' || (decision.kind === 'blocked' && decision.heldResult !== undefined)) return writeFinished(target, decision);
  if (await wroteWait(target, decision)) return decision;
  await writePlainDecision(target, decision);
  return withoutResultsWait(decision);
}

async function writePlainDecision(target: FinalizeTarget, decision: Decision): Promise<void> {
  if (decision.kind === 'blocked' && decision.configChange !== undefined) {
    await writeConfigWait(target, decision.configChange, decision.reason);
    return;
  }
  if (decision.kind === 'blocked' && decision.waitsOn !== undefined) {
    const { reason, waitsOn } = decision;
    await updateWithRetry(target, (ticket) => prerequisitePatch(ticket, reason, waitsOn));
    return;
  }
  const patch = ticketPatchFor(decision);
  if (patch !== undefined) {
    const write = needsKevinsHands(decision) ? writeKevinSteps : updateWithRetry;
    await write(target, { ...patch, ...writeContext(target, decision) });
    return;
  }
  if (decision.kind === 'limit_hit' && target.claimToken !== undefined) await releaseWithRetry(target, target.claimToken, LIMIT_RELEASE_REASON);
  if (decision.kind === 'stopped') await blockStopped(target, decision.reason, decision.byKevin !== false);
  if (decision.kind === RELEASE_STOP_OUTCOME && target.claimToken !== undefined) await releaseWithRetry(target, target.claimToken, target.redact(decision.reason));
  if (decision.kind === 'requeued' && target.claimToken !== undefined) await releaseWithRetry(target, target.claimToken, target.redact(requeueReason(decision.reason)));
}

async function requestStatusOf(target: FinalizeTarget, request: string): Promise<string | undefined> {
  for (let attempt = 1; ; attempt += 1) {
    const read = await requestReadOnce(target.wb, request);
    if (!('error' in read)) return read.status;
    if (attempt >= FINALIZE_ATTEMPTS || !isRetryable(read.error)) return undefined;
    await sleep(target.retryDelayMs * attempt);
  }
}

async function requestReadOnce(wb: WorkbenchClient, request: string): Promise<{ status: string } | { error: unknown }> {
  try {
    return { status: (await wb.getTicket(request)).status };
  } catch (error) {
    return { error };
  }
}

function deployRetryFields(retry: DeployPending | undefined): Record<string, unknown> {
  if (retry === undefined) return {};
  return { deployRetryCommit: retry.commit, ...(retry.jobId === undefined ? {} : { deployRetryJob: retry.jobId }), ...(retry.merge === undefined ? {} : { deployRetryMerge: retry.merge }) };
}

export function outcomeEventFor(decision: Decision): { kind: EventKind; payload: Record<string, unknown> } | undefined {
  if (decision.kind === 'done') return { kind: 'done', payload: { summary: decision.result.summary, evidence: decision.result.evidence } };
  if (decision.kind === 'blocked' && decision.configChange !== undefined) return { kind: 'blocked', payload: { reason: decision.reason, ...configChangeEventFields(decision.configChange) } };
  if (decision.kind === 'blocked') {
    const ships = mergeVerified(decision) ? { shipsOnRelease: true } : {};
    const waits = decision.releaseWait !== undefined || decision.secondAgent !== undefined || decision.secondCheck === true || decision.deployRetry !== undefined || (decision.waitsOn?.length ?? 0) > 0 ? { waitsOnCode: true } : {};
    const results = decision.resultsWait === undefined ? {} : { cause: RESULTS_WAIT_CAUSE, waitsOnCode: true };
    const cause = blockerCauseOf(decision);
    const checks = decision.secondCheck === true ? { secondCheck: true } : {};
    return { kind: 'blocked', payload: { reason: decision.reason, ...checks, ...(cause === undefined ? {} : { cause }), ...waits, ...ships, ...results, ...deployRetryFields(decision.deployRetry) } };
  }
  if (decision.kind === 'setup_failed') return { kind: 'blocked', payload: { reason: setupFailureReason(decision.message, decision.outage) } };
  if (decision.kind === 'timed_out') return { kind: 'blocked', payload: { reason: decision.reason } };
  if (decision.kind === 'healing_blocked') return { kind: 'blocked', payload: { reason: healingBlockReason(decision.reason) } };
  if (decision.kind === 'limit_hit') return { kind: 'usage_pause', payload: { resetsAt: decision.resetsAt ?? null } };
  if (decision.kind === 'lost_claim') return { kind: 'error', payload: { message: 'Workbench lease lost; coordinator killed' } };
  return undefined;
}
