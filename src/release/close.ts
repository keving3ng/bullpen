/**
 * BULLPEN-163: after a release is live and healthy (Keg's self-deploy `succeeded`, watch passed), each ticket it shipped
 * that waits on a release is marked done with a `## Proof` block naming Keg's release, the commit and the health watch.
 * Only a trusted ticket (dispatch's rule) is closed, and only when it waits on a release: blocked with cause
 * `dependency`, owner `agent` and the awaiting-release action. Review tickets (Kevin's queue), user-owned blocks,
 * in-progress tickets and anything else are left alone.
 */
import type { TicketState, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { AWAITING_RELEASE_ACTION } from '../coordinator/finalize.js';
import { hasWorkbenchHoldLabel } from '../ask-first-labels.js';
import { errorMessage } from '../errors.js';

const BLOCKED = 'blocked';
const DONE = 'done';
const RELEASE_WAIT_CAUSE = 'dependency';
const RELEASE_WAIT_OWNER = 'agent';
const USER_OWNER = 'user';
const HELD_CAUSE = 'verification';
const HELD_RESOLUTION = { owner: 'agent', action: 'Leon reviews' };
/** The status reported for a shipped ticket left open because it is not a trusted ticket. */
export const UNTRUSTED_SKIP = 'untrusted';
/** The status reported for a shipped ticket left open because it is on hold (BULLPEN-427). */
const HELD_SKIP = 'on hold';

export interface ShippedRelease {
  selfDeployId: string;
  releaseId: string;
  commit: string;
  /** Keg's health watch result, e.g. `passed`. */
  watch: string;
  /** Every ticket the release carries (named in the proof). */
  tickets: readonly string[];
  /** The ones the job may close (trusted, named by a commit that is not a revert). */
  closable: readonly string[];
}

export interface CloseDeps {
  workbench: Pick<WorkbenchClient, 'getTicketState' | 'updateTicket'>;
  /** Dispatch's trust rule for a bullpen ticket: an untrusted ticket is never closed. */
  isTrusted: (ticket: WorkbenchTicket) => Promise<boolean>;
  redact: (text: string) => string;
}

export interface CloseShippedDeps extends CloseDeps {
  /** Kevin's hold in Bullpen (`/hold`) on this ticket: a held ticket is never closed. */
  isHeld: (ticketId: string) => boolean;
}

/** What happened to each shipped ticket. */
export interface CloseOutcome {
  closed: string[];
  skipped: Array<{ ticket: string; status: string }>;
  failed: Array<{ ticket: string; message: string }>;
}

/** The result Workbench stores: a deploy-only close in the `slop.py proof` format (Workbench docs/agents.md, BENCH-132). */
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

/**
 * BULLPEN-201: blocker reasons that only ever meant "merged, waiting for a release": the per-ticket scope refusal (now
 * gone), a self-deploy that waited for Kevin's tap or that Keg superseded, refused as busy, or found on a stale base.
 * Tickets stuck on these before main was released as a whole close with the first release that carries them.
 */
const RELEASE_WAIT_REASONS: readonly RegExp[] = [
  /This release bundles /,
  /BULLPEN_SELF_DEPLOY_ALSO/,
  /self-deploy waiting for Kevin's approval/,
  /self-deploy superseded/,
  /keg refused: self_deploy_(frozen|rate_limited|in_flight)/,
  /\bstale_base\b/,
];

/**
 * Whether the ticket waits on a release: blocked by Bullpen's awaiting-release blocker (BULLPEN-163), or (BULLPEN-201)
 * blocked on agent or Kevin for one of the old release-wait reasons above.
 */
export function waitsOnRelease(state: TicketState): boolean {
  if (state.ticket.status !== BLOCKED || state.blocker === undefined) return false;
  const { cause, reason, resolutionOwner, resolutionAction } = state.blocker;
  if (cause === RELEASE_WAIT_CAUSE && resolutionOwner === RELEASE_WAIT_OWNER && resolutionAction === AWAITING_RELEASE_ACTION) return true;
  const owner = resolutionOwner ?? RELEASE_WAIT_OWNER;
  return [RELEASE_WAIT_OWNER, USER_OWNER].includes(owner) && RELEASE_WAIT_REASONS.some((pattern) => pattern.test(reason));
}

/**
 * BULLPEN-201: a ticket the release reviewer held (left out of a candidate release) goes back for rework: blocked with the
 * findings for Leon, when it is trusted and still waits on a release. Anything else is left as it is.
 */
export type HeldResult = 'sent' | 'not_waiting' | 'untrusted';

/**
 * BULLPEN-304 review: 'not_waiting' (done, or moved on for another reason) needs no word to Kevin; 'untrusted' is the
 * one case the caller must tell someone about.
 */
export async function sendBackHeld(deps: CloseDeps, ticketId: string, reason: string): Promise<HeldResult> {
  const state = await deps.workbench.getTicketState(ticketId);
  if (!waitsOnRelease(state)) return 'not_waiting';
  if (!(await deps.isTrusted(state.ticket))) return 'untrusted';
  const blocker = { cause: HELD_CAUSE, reason: deps.redact(reason), resolution: HELD_RESOLUTION };
  await deps.workbench.updateTicket(ticketId, state.ticket.version, { status: BLOCKED, blocker });
  return 'sent';
}

/** Closes one ticket when it is trusted and waits on a release; returns why it was left otherwise. */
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

/** Closes one ticket and records what happened to it in `outcome`; never throws. */
async function closeInto(deps: CloseShippedDeps, release: ShippedRelease, ticket: string, outcome: CloseOutcome): Promise<void> {
  try {
    const leftIn = await closeOne(deps, release, ticket);
    if (leftIn === undefined) outcome.closed.push(ticket);
    else outcome.skipped.push({ ticket, status: leftIn });
  } catch (error) {
    outcome.failed.push({ ticket, message: deps.redact(errorMessage(error)) });
  }
}

/** Closes every shipped ticket it may; one failure never stops the others. */
export async function closeShippedTickets(deps: CloseShippedDeps, release: ShippedRelease): Promise<CloseOutcome> {
  const outcome: CloseOutcome = { closed: [], skipped: [], failed: [] };
  for (const ticket of release.closable) await closeInto(deps, release, ticket, outcome);
  return outcome;
}
