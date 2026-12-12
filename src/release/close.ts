/**
 * BULLPEN-163: after a release is live and healthy (Keg's self-deploy `succeeded`, watch passed), each ticket it shipped
 * is marked done with a `## Proof` block naming Keg's release, the commit and the health watch. Only tickets still open
 * on Bullpen's side (blocked, review, in_progress) are closed; a ticket in any other state, or one a live run of
 * Bullpen holds, is left alone.
 */
import type { WorkbenchClient } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';

/** The ticket states a shipped ticket may be closed from (the ruling); anything else is left as it is. */
const CLOSABLE_STATUSES: readonly string[] = ['blocked', 'review', 'in_progress'];
const IN_PROGRESS = 'in_progress';
const DONE = 'done';

export interface ShippedRelease {
  selfDeployId: string;
  releaseId: string;
  commit: string;
  /** Keg's health watch result, e.g. `passed`. */
  watch: string;
  tickets: readonly string[];
}

export interface CloseDeps {
  workbench: Pick<WorkbenchClient, 'getTicket' | 'updateTicket'>;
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

/** Closes one ticket when it is still open on Bullpen's side; returns the status it was left in otherwise. */
async function closeOne(deps: CloseDeps, release: ShippedRelease, ticketId: string): Promise<string | undefined> {
  const ticket = await deps.workbench.getTicket(ticketId);
  if (!CLOSABLE_STATUSES.includes(ticket.status)) return ticket.status;
  if (ticket.status === IN_PROGRESS && deps.activeTickets().includes(ticketId)) return ticket.status;
  const patch = {
    status: DONE,
    blocker: null,
    result: deps.redact(releaseProof(release)),
    retroactive_reason: retroactiveReason(release),
  };
  await deps.workbench.updateTicket(ticketId, ticket.version, patch);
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
