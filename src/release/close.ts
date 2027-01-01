import type { TicketState, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { AWAITING_RELEASE_ACTION } from '../coordinator/finalize.js';
import { isMarkedHeld } from '../kevin-hold.js';
import { errorMessage } from '../errors.js';
import { whenOnKevinsList, withdrawnBecause } from '../off-kevin-list.js';
import { isSecurityLabel, isSecurityTicket, secondAgentBlocker, secondAgentReason, UNREADABLE_TESTS_WARNING } from '../second-agent.js';
import type { TestResult } from '../coordinator/run-facts.js';

const BLOCKED = 'blocked';
const READY = 'ready';
const RELEASE_WAIT_CAUSES: readonly string[] = ['release', 'dependency'];
const RELEASE_WAIT_OWNER = 'agent';
const USER_OWNER = 'user';
const HELD_CAUSE = 'verification';
const HELD_RESOLUTION = { owner: 'agent', action: 'Leon reviews' };
export const UNTRUSTED_SKIP = 'untrusted';
const HELD_SKIP = 'on hold';
const REVIEW_SKIP = 'for review';
const SECOND_AGENT_SKIP = 'for a second agent';

export interface CloseDeps {
  workbench: Pick<WorkbenchClient, 'getTicketState' | 'updateTicket'>;
  isTrusted: (ticket: WorkbenchTicket) => Promise<boolean>;
  redact: (text: string) => string;
}

export interface SettleDeps extends CloseDeps {
  isHeld: (ticketId: string) => boolean;
  liveCommit: string;
  lastTestResult: (ticketId: string) => TestResult;
  now: () => Date;
}

export interface CloseOutcome {
  closed: string[];
  skipped: Array<{ ticket: string; status: string }>;
  failed: Array<{ ticket: string; message: string }>;
}

const RELEASE_WAIT_REASONS: readonly RegExp[] = [
  /This release bundles /,
  /BULLPEN_SELF_DEPLOY_ALSO/,
  /self-deploy waiting for Kevin's approval/,
  /self-deploy superseded/,
  /keg refused: self_deploy_(frozen|rate_limited|in_flight)/,
  /\bstale_base\b/,
];

export function waitsOnRelease(state: TicketState): boolean {
  if (state.ticket.status !== BLOCKED || state.blocker === undefined) return false;
  const { cause, reason, resolutionOwner, resolutionAction } = state.blocker;
  if (RELEASE_WAIT_CAUSES.includes(cause) && resolutionOwner === RELEASE_WAIT_OWNER && resolutionAction === AWAITING_RELEASE_ACTION) return true;
  const owner = resolutionOwner ?? RELEASE_WAIT_OWNER;
  return [RELEASE_WAIT_OWNER, USER_OWNER].includes(owner) && RELEASE_WAIT_REASONS.some((pattern) => pattern.test(reason));
}

export type HeldResult = 'sent' | 'not_waiting' | 'untrusted';

export async function sendBackHeld(deps: CloseDeps, ticketId: string, reason: string, rerun = false): Promise<HeldResult> {
  const state = await deps.workbench.getTicketState(ticketId);
  return waitsOnRelease(state) ? writeBack(deps, state, reason, rerun) : 'not_waiting';
}

export async function writeBack(deps: CloseDeps, state: TicketState, reason: string, rerun: boolean): Promise<'sent' | 'untrusted'> {
  if (!(await deps.isTrusted(state.ticket))) return 'untrusted';
  const blocker = { cause: HELD_CAUSE, reason: deps.redact(reason), resolution: HELD_RESOLUTION };
  const patch = rerun ? { status: READY, blocker: null } : { status: BLOCKED, blocker };
  const next = rerun ? 'is running it again' : 'handed it to Leon to review';
  const withdrawn = withdrawnBecause(deps, `The release wait no longer needs Kevin: Bullpen ${next}. ${reason}`);
  await deps.workbench.updateTicket(state.ticket.id, state.ticket.version, { ...patch, ...whenOnKevinsList(state, withdrawn) });
  return 'sent';
}

async function parkForSecondAgent(deps: SettleDeps, state: TicketState): Promise<string> {
  const tests = deps.lastTestResult(state.ticket.id);
  const named = secondAgentReason(deps.liveCommit, tests === 'failed');
  const reason = deps.redact(tests === 'unreadable' ? `${named} ${UNREADABLE_TESTS_WARNING}` : named);
  const withdrawn = withdrawnBecause(deps, `The release wait no longer needs Kevin. ${reason}`);
  await deps.workbench.updateTicket(state.ticket.id, state.ticket.version, { status: BLOCKED, blocker: secondAgentBlocker(reason, deps.now()), ...whenOnKevinsList(state, withdrawn) });
  return SECOND_AGENT_SKIP;
}

export async function keepHeldOrSecured(deps: SettleDeps, state: TicketState): Promise<string | undefined> {
  const unsecured = { ...state.ticket, labels: state.ticket.labels.filter((label) => !isSecurityLabel(label)) };
  if (isMarkedHeld({ ticket: unsecured, blocker: state.blocker }) || deps.isHeld(state.ticket.id)) return HELD_SKIP;
  return isSecurityTicket(state.ticket) ? parkForSecondAgent(deps, state) : undefined;
}

async function handToReview(deps: SettleDeps, ticketId: string, reason: string): Promise<string> {
  const state = await deps.workbench.getTicketState(ticketId);
  if (!(await deps.isTrusted(state.ticket))) return UNTRUSTED_SKIP;
  if (!waitsOnRelease(state)) return state.ticket.status;
  const kept = await keepHeldOrSecured(deps, state);
  if (kept !== undefined) return kept;
  const sent = await sendBackHeld(deps, ticketId, reason);
  return sent === 'sent' ? REVIEW_SKIP : state.ticket.status;
}

export async function handUnconfirmedToReview(deps: SettleDeps, tickets: readonly string[], reason: string, outcome: CloseOutcome): Promise<void> {
  for (const ticket of tickets) {
    try {
      outcome.skipped.push({ ticket, status: await handToReview(deps, ticket, reason) });
    } catch (error) {
      outcome.failed.push({ ticket, message: deps.redact(errorMessage(error)) });
    }
  }
}
