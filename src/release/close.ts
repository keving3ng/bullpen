/**
 * BULLPEN-163: after a release is live and healthy (Keg's self-deploy `succeeded`, watch passed), each ticket it shipped
 * that waits on a release is marked done with a `## Proof` block naming Keg's release, the commit and the health watch.
 * Only a trusted ticket (dispatch's rule) is closed, and only when it waits on a release: blocked with cause
 * `dependency`, owner `agent` and the awaiting-release action, or in_progress with no live claim (nobody else is
 * working it). Review tickets (Kevin's queue), user-owned blocks and anything else are left alone.
 */
import type { TicketState, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { AWAITING_RELEASE_ACTION } from '../coordinator/finalize.js';
import { errorMessage } from '../errors.js';

const BLOCKED = 'blocked';
const IN_PROGRESS = 'in_progress';
const DONE = 'done';
const RELEASE_WAIT_CAUSE = 'dependency';
const RELEASE_WAIT_OWNER = 'agent';
/** The status reported for a shipped ticket left open because it is not a trusted ticket. */
export const UNTRUSTED_SKIP = 'untrusted';

export interface ShippedRelease {
  selfDeployId: string;
  releaseId: string;
  commit: string;
  /** Keg's health watch result, e.g. `passed`. */
  watch: string;
  tickets: readonly string[];
}

export interface CloseDeps {
  workbench: Pick<WorkbenchClient, 'getTicketState' | 'updateTicket'>;
  /** Dispatch's trust rule for a bullpen ticket: an untrusted ticket is never closed. */
  isTrusted: (ticket: WorkbenchTicket) => Promise<boolean>;
  /** Tickets a live Bullpen run holds right now: their run finishes them. */
  activeTickets: () => readonly string[];
  redact: (text: string) => string;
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

/** Whether the ticket waits on a release: blocked by Bullpen's awaiting-release blocker, or in progress unclaimed. */
export function waitsOnRelease(state: TicketState): boolean {
  if (state.ticket.status === IN_PROGRESS) return state.claimActive === false;
  if (state.ticket.status !== BLOCKED || state.blocker === undefined) return false;
  const { cause, resolutionOwner, resolutionAction } = state.blocker;
  return cause === RELEASE_WAIT_CAUSE && resolutionOwner === RELEASE_WAIT_OWNER && resolutionAction === AWAITING_RELEASE_ACTION;
}

/** Closes one ticket when it is trusted and waits on a release; returns why it was left otherwise. */
async function closeOne(deps: CloseDeps, release: ShippedRelease, ticketId: string): Promise<string | undefined> {
  const state = await deps.workbench.getTicketState(ticketId);
  if (!(await deps.isTrusted(state.ticket))) return UNTRUSTED_SKIP;
  if (!waitsOnRelease(state) || deps.activeTickets().includes(ticketId)) return state.ticket.status;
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
async function closeInto(deps: CloseDeps, release: ShippedRelease, ticket: string, outcome: CloseOutcome): Promise<void> {
  try {
    const leftIn = await closeOne(deps, release, ticket);
    if (leftIn === undefined) outcome.closed.push(ticket);
    else outcome.skipped.push({ ticket, status: leftIn });
  } catch (error) {
    outcome.failed.push({ ticket, message: deps.redact(errorMessage(error)) });
  }
}

/** Closes every shipped ticket it may; one failure never stops the others. */
export async function closeShippedTickets(deps: CloseDeps, release: ShippedRelease): Promise<CloseOutcome> {
  const outcome: CloseOutcome = { closed: [], skipped: [], failed: [] };
  for (const ticket of release.tickets) await closeInto(deps, release, ticket, outcome);
  return outcome;
}
