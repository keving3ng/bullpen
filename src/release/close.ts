import type { TicketState, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { AWAITING_RELEASE_ACTION } from '../coordinator/finalize.js';
import { hasWorkbenchHoldLabel } from '../ask-first-labels.js';
import { errorMessage } from '../errors.js';

const BLOCKED = 'blocked';
const DONE = 'done';
const READY = 'ready';
const RELEASE_WAIT_CAUSE = 'dependency';
const RELEASE_WAIT_OWNER = 'agent';
const USER_OWNER = 'user';
const HELD_CAUSE = 'verification';
const HELD_RESOLUTION = { owner: 'agent', action: 'Leon reviews' };
export const UNTRUSTED_SKIP = 'untrusted';
const HELD_SKIP = 'on hold';

export interface ShippedRelease {
  selfDeployId: string;
  releaseId: string;
  commit: string;
  watch: string;
  tickets: readonly string[];
  closable: readonly string[];
}

export interface CloseDeps {
  workbench: Pick<WorkbenchClient, 'getTicketState' | 'updateTicket'>;
  isTrusted: (ticket: WorkbenchTicket) => Promise<boolean>;
  redact: (text: string) => string;
}

export interface CloseShippedDeps extends CloseDeps {
  isHeld: (ticketId: string) => boolean;
}

export interface CloseOutcome {
  closed: string[];
  skipped: Array<{ ticket: string; status: string }>;
  failed: Array<{ ticket: string; message: string }>;
}

export function releaseProof(release: ShippedRelease): string {
  const short = release.commit.slice(0, 12);
  const carried = `n/a: deploy-only close; the change and its checks were merged to main before ${short}`;
  return [
    `Live: shipped by Bullpen's release job in Keg release ${release.releaseId} (self-deploy ${release.selfDeployId}) at ${release.commit}.`,
    '',
    '## Proof',
    `change: released ${release.tickets.join(', ')} together at ${release.commit}`,
    `slop: ${carried}`,
    'tests: npm test passed in the release workspace before submit; Keg built the commit and ran the suite',
    `red/green: ${carried}`,
    `ui: ${carried}`,
    `live: Keg release ${release.releaseId}, self-deploy ${release.selfDeployId} succeeded, commit ${release.commit}, health watch ${release.watch}`,
    "not verified: n/a: Keg's health watch checked the live release",
  ].join('\n');
}

function retroactiveReason(release: ShippedRelease): string {
  return `Keg self-deploy ${release.selfDeployId} released ${release.commit} (release ${release.releaseId}); the ticket holds no claim`;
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
  if (cause === RELEASE_WAIT_CAUSE && resolutionOwner === RELEASE_WAIT_OWNER && resolutionAction === AWAITING_RELEASE_ACTION) return true;
  const owner = resolutionOwner ?? RELEASE_WAIT_OWNER;
  return [RELEASE_WAIT_OWNER, USER_OWNER].includes(owner) && RELEASE_WAIT_REASONS.some((pattern) => pattern.test(reason));
}

export type HeldResult = 'sent' | 'not_waiting' | 'untrusted';

export async function sendBackHeld(deps: CloseDeps, ticketId: string, reason: string, rerun = false): Promise<HeldResult> {
  const state = await deps.workbench.getTicketState(ticketId);
  if (!waitsOnRelease(state)) return 'not_waiting';
  if (!(await deps.isTrusted(state.ticket))) return 'untrusted';
  const blocker = { cause: HELD_CAUSE, reason: deps.redact(reason), resolution: HELD_RESOLUTION };
  const patch = rerun ? { status: READY, blocker: null } : { status: BLOCKED, blocker };
  await deps.workbench.updateTicket(ticketId, state.ticket.version, patch);
  return 'sent';
}

async function closeOne(deps: CloseShippedDeps, release: ShippedRelease, ticketId: string): Promise<string | undefined> {
  const state = await deps.workbench.getTicketState(ticketId);
  if (!(await deps.isTrusted(state.ticket))) return UNTRUSTED_SKIP;
  if (!waitsOnRelease(state)) return state.ticket.status;
  if (hasWorkbenchHoldLabel(state.ticket.labels) || deps.isHeld(ticketId)) return HELD_SKIP;
  const patch = {
    status: DONE,
    blocker: null,
    result: deps.redact(releaseProof(release)),
    retroactive_reason: retroactiveReason(release),
  };
  await deps.workbench.updateTicket(ticketId, state.ticket.version, patch);
  return undefined;
}

async function closeInto(deps: CloseShippedDeps, release: ShippedRelease, ticket: string, outcome: CloseOutcome): Promise<void> {
  try {
    const leftIn = await closeOne(deps, release, ticket);
    if (leftIn === undefined) outcome.closed.push(ticket);
    else outcome.skipped.push({ ticket, status: leftIn });
  } catch (error) {
    outcome.failed.push({ ticket, message: deps.redact(errorMessage(error)) });
  }
}

export async function closeShippedTickets(deps: CloseShippedDeps, release: ShippedRelease): Promise<CloseOutcome> {
  const outcome: CloseOutcome = { closed: [], skipped: [], failed: [] };
  for (const ticket of release.closable) await closeInto(deps, release, ticket, outcome);
  return outcome;
}
