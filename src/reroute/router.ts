import type { DatabaseSync } from 'node:sqlite';
import { isWorkbenchUnreachable, WorkbenchError } from '../clients/workbench.js';
import type { TicketState, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { assessTicket, capabilityFingerprint, capabilityOf, isCapabilityBlock, weeklyCapabilityReport } from '../triage/capability-ledger.js';
import type { CapabilityConfig } from '../triage/capability-ledger.js';
import { ticketTextFingerprint } from '../triage/select.js';
import type { ProjectTickets } from '../triage/select.js';
import { rerouteLabel, reroutedTo, withoutRerouteLabels } from './label.js';
import { planReroute } from './policy.js';
import type { RerouteAgent, RerouteMode, ReroutePlan } from './policy.js';
import { rerouteGate } from './report.js';
import {
  agentsTried, endTransfer, markExplained, moveTransfer, openTransfers, recordRecommendation, reserveTransfer, settleRecommendation, setWaitingOn, startReturn, unsettledRecommendations,
} from './store.js';
import type { EndedTransferState, Recommendation, RecommendationOutcome, Transfer } from './store.js';

export const REROUTE_AGENT = 'bullpen-router';
export const OFFER_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_WRITES_PER_TICK = 3;
const TRANSFER_LEASE_SECONDS = 120;
const OWN_AGENT_PREFIX = 'bullpen';
const READY = 'ready';
const DONE = 'done';
const BLOCKED = 'blocked';
const CANCELLED = 'cancelled';

export interface RerouterDeps {
  db: DatabaseSync;
  redactor: Redactor;
  workbench: Pick<WorkbenchClient, 'getTicketState' | 'updateTicket' | 'claim' | 'release' | 'comment'>;
  capability: CapabilityConfig;
  settings: { mode: RerouteMode; agents: readonly RerouteAgent[] };
  isProtectedTicket(ticket: Pick<WorkbenchTicket, 'projectId'>): boolean;
  refuse(ticket: WorkbenchTicket): Promise<string | undefined>;
  now(): Date;
}

type Assessed = { fits: true } | { fits: false; reasons: string[]; plan: ReroutePlan };

function assess(deps: RerouterDeps, ticket: WorkbenchTicket, ignoreTried: boolean): Assessed {
  const { result } = assessTicket(ticket, ticket.projectId, deps.capability);
  if (result.verdict !== 'unavailable') return { fits: true };
  const plan = planReroute({
    gaps: result.gaps, workbenchProject: ticket.projectId, protectedProject: deps.isProtectedTicket(ticket), agents: deps.settings.agents,
    ...(ignoreTried ? {} : { tried: agentsTried(deps.db, ticket.id, ticketTextFingerprint(ticket)) }),
  });
  return { fits: false, reasons: result.gaps.map((gap) => gap.reason).sort(), plan };
}

function log(deps: RerouterDeps, ticket: string, payload: Record<string, unknown>): void {
  appendEvent(deps.db, deps.redactor, { actor: REROUTE_AGENT, kind: 'reroute', ticket, payload });
}

function logError(deps: RerouterDeps, ticket: string | undefined, stage: string, error: unknown): void {
  appendEvent(deps.db, deps.redactor, { actor: REROUTE_AGENT, kind: 'error', ...(ticket === undefined ? {} : { ticket }), payload: { stage, message: errorMessage(error) } });
}

function settle(deps: RerouterDeps, recommendation: Pick<Recommendation, 'id' | 'ticket'>, outcome: RecommendationOutcome): void {
  settleRecommendation(deps.db, recommendation.id, outcome, deps.now());
  log(deps, recommendation.ticket, { step: 'checked', recommendation: recommendation.id, outcome });
}

function runOutcome(db: DatabaseSync, recommendation: Recommendation): RecommendationOutcome | undefined {
  const rows = db.prepare('SELECT outcome, reason FROM runs WHERE upper(ticket) = ? AND started_at >= ? AND ended_at IS NOT NULL ORDER BY ended_at').all(recommendation.ticket, recommendation.createdAt);
  if (rows.some((row) => row['outcome'] === DONE)) return 'false_block';
  return rows.some((row) => row['outcome'] === BLOCKED && isCapabilityBlock(String(row['reason'] ?? ''))) ? 'confirmed' : undefined;
}

async function claimOutcome(deps: RerouterDeps, recommendation: Recommendation): Promise<RecommendationOutcome | undefined> {
  const { claimOwner, claimActive } = await deps.workbench.getTicketState(recommendation.ticket);
  if (claimActive !== true || claimOwner === undefined || claimOwner.startsWith(OWN_AGENT_PREFIX)) return undefined;
  return recommendation.agent === undefined || recommendation.agent === claimOwner ? 'confirmed' : 'misroute';
}

async function compareWithOutcomes(deps: RerouterDeps, listed: readonly ProjectTickets[]): Promise<void> {
  const projects = new Map(listed.map((project) => [project.projectId, new Map(project.open.map((ticket) => [ticket.id.toUpperCase(), ticket]))]));
  const inTransfer = new Set(openTransfers(deps.db).map((transfer) => transfer.ticket));
  for (const recommendation of unsettledRecommendations(deps.db)) {
    const ran = runOutcome(deps.db, recommendation);
    if (ran !== undefined) {
      settle(deps, recommendation, ran);
      continue;
    }
    const project = projects.get(recommendation.workbenchProject);
    if (project === undefined || inTransfer.has(recommendation.ticket)) continue;
    const ticket = project.get(recommendation.ticket);
    if (ticket === undefined) settle(deps, recommendation, 'unverified');
    else if (ticketTextFingerprint(ticket) !== recommendation.textFingerprint) settle(deps, recommendation, 'superseded');
    else if (ticket.claimActive) await compareWithClaim(deps, recommendation);
  }
}

async function compareWithClaim(deps: RerouterDeps, recommendation: Recommendation): Promise<void> {
  try {
    const outcome = await claimOutcome(deps, recommendation);
    if (outcome !== undefined) settle(deps, recommendation, outcome);
  } catch (error) {
    logError(deps, recommendation.ticket, 'reroute_compare', error);
  }
}

function finish(deps: RerouterDeps, transfer: Transfer, state: EndedTransferState, detail: string): void {
  endTransfer(deps.db, transfer.id, state, detail, deps.now());
  log(deps, transfer.ticket, { step: state, transfer: transfer.id, agent: transfer.agent, detail });
  const gaveBack = state === 'returned' && transfer.acceptedAt !== undefined;
  const outcome = state === 'completed' ? 'confirmed' : state === 'misrouted' || gaveBack ? 'misroute' : undefined;
  if (outcome !== undefined) settle(deps, { id: transfer.recommendation, ticket: transfer.ticket }, outcome);
}

async function takeBack(deps: RerouterDeps, transfer: Transfer, endsAs: EndedTransferState, detail: string): Promise<void> {
  const reason = deps.redactor.redact(detail);
  startReturn(deps.db, transfer.id, endsAs, reason);
  await finishReturn(deps, { ...transfer, state: 'returning', endsAs, detail: reason });
}

function isFinished(state: TicketState): boolean {
  return state.ticket.status === DONE || state.ticket.status === CANCELLED;
}

function finishClosed(deps: RerouterDeps, transfer: Transfer, state: TicketState): void {
  if (state.ticket.status === DONE && transfer.acceptedAt !== undefined) finish(deps, transfer, 'completed', `${transfer.agent} finished the ticket`);
  else finish(deps, transfer, 'closed', `the ticket was ${state.ticket.status} without ${transfer.agent} seen finishing it`);
}

async function finishReturn(deps: RerouterDeps, transfer: Transfer): Promise<void> {
  const state = await deps.workbench.getTicketState(transfer.ticket);
  if (isFinished(state)) {
    finishClosed(deps, transfer, state);
    return;
  }
  if (state.claimActive === true) {
    if (transfer.offeredAt !== undefined && state.claimOwner === transfer.agent) accept(deps, transfer);
    return;
  }
  if (state.ticket.labelsUnreadable === true) return;
  const kept = withoutRerouteLabels(state.ticket.labels);
  if (kept.length !== state.ticket.labels.length) {
    await deps.workbench.updateTicket(transfer.ticket, state.ticket.version, { labels: kept });
  }
  const endsAs = transfer.endsAs ?? 'failed';
  const detail = transfer.detail ?? 'the hand-off was interrupted';
  finish(deps, transfer, endsAs, detail);
  await tryComment(deps, transfer.ticket, `Hand-off to ${transfer.agent} ended (${endsAs.replace('_', ' ')}): ${detail}. The ticket keeps its status, priority and dependencies, and Bullpen will not offer the same text to ${transfer.agent} again if it was already offered.`);
}

async function tryComment(deps: RerouterDeps, ticket: string, body: string): Promise<boolean> {
  try {
    await deps.workbench.comment(ticket, deps.redactor.redact(body));
    return true;
  } catch (error) {
    logError(deps, ticket, 'reroute_comment', error);
    return false;
  }
}

function accept(deps: RerouterDeps, transfer: Transfer): void {
  moveTransfer(deps.db, transfer.id, 'accepted', deps.now());
  log(deps, transfer.ticket, { step: 'accepted', transfer: transfer.id, agent: transfer.agent });
}

async function offerProblem(deps: RerouterDeps, transfer: Transfer, ticket: WorkbenchTicket): Promise<string | undefined> {
  if (ticketTextFingerprint(ticket) !== transfer.textFingerprint) return 'the ticket\'s text changed';
  const assessed = assess(deps, ticket, true);
  if (assessed.fits) return 'a run can do it now';
  if (assessed.plan.kind === 'explain') return assessed.plan.explanation;
  if (assessed.plan.agent !== transfer.agent) return `${transfer.agent} may no longer take it`;
  return deps.refuse({ ...ticket, labels: withoutRerouteLabels(ticket.labels), status: READY, claimActive: false });
}

async function followOffer(deps: RerouterDeps, transfer: Transfer, state: TicketState): Promise<void> {
  if (state.claimActive === true) {
    if (state.claimOwner === REROUTE_AGENT) return;
    if (state.claimOwner === transfer.agent) accept(deps, transfer);
    else await takeBack(deps, transfer, 'misrouted', 'another agent claimed the ticket');
    return;
  }
  if (deps.settings.mode !== 'on') {
    await takeBack(deps, transfer, 'rolled_back', 'hand-offs were turned off');
    return;
  }
  if (reroutedTo(state.ticket.labels) !== transfer.agent) {
    await takeBack(deps, transfer, 'returned', 'its hand-off label was removed');
    return;
  }
  if (state.ticket.status !== READY) {
    await takeBack(deps, transfer, 'returned', `the ticket became ${state.ticket.status}`);
    return;
  }
  const problem = await offerProblem(deps, transfer, state.ticket);
  if (problem !== undefined) {
    await takeBack(deps, transfer, 'returned', problem);
    return;
  }
  const offeredAt = Date.parse(transfer.offeredAt ?? transfer.createdAt);
  if (deps.now().getTime() - offeredAt >= OFFER_TTL_MS) await takeBack(deps, transfer, 'returned', `${transfer.agent} did not claim it within a day`);
}

async function followAccepted(deps: RerouterDeps, transfer: Transfer, state: TicketState): Promise<void> {
  if (state.claimActive === true) {
    if (state.claimOwner !== transfer.agent) await takeBack(deps, transfer, 'misrouted', 'another agent claimed the ticket');
    return;
  }
  if (state.ticket.status === READY || state.ticket.status === BLOCKED) await takeBack(deps, transfer, 'returned', `${transfer.agent} gave it back (${state.ticket.status})`);
}

async function followTransfer(deps: RerouterDeps, transfer: Transfer): Promise<void> {
  if (transfer.state === 'reserved') {
    await takeBack(deps, transfer, 'failed', 'Bullpen restarted during the hand-off');
    return;
  }
  if (transfer.state === 'returning') {
    await finishReturn(deps, transfer);
    return;
  }
  const state = await deps.workbench.getTicketState(transfer.ticket);
  if (isFinished(state)) finishClosed(deps, transfer, state);
  else if (transfer.state === 'accepted') await followAccepted(deps, transfer, state);
  else await followOffer(deps, transfer, state);
}

async function followTransfers(deps: RerouterDeps): Promise<void> {
  for (const transfer of openTransfers(deps.db)) {
    try {
      await followTransfer(deps, transfer);
    } catch (error) {
      logError(deps, transfer.ticket, 'reroute_follow', error);
    }
  }
}

function recommend(deps: RerouterDeps, listed: readonly ProjectTickets[]): Recommendation[] {
  const recommendations: Recommendation[] = [];
  for (const ticket of listed.flatMap((project) => project.open)) {
    if (ticket.status !== READY || ticket.claimActive || reroutedTo(ticket.labels) !== undefined) continue;
    const assessed = assess(deps, ticket, false);
    if (assessed.fits) continue;
    const stored = recordRecommendation(deps.db, {
      ticket: ticket.id, workbenchProject: ticket.projectId, version: ticket.version, textFingerprint: ticketTextFingerprint(ticket), reasons: assessed.reasons, plan: assessed.plan,
    }, deps.now());
    if (stored.isNew) log(deps, stored.recommendation.ticket, { step: 'suggested', recommendation: stored.recommendation.id, reasons: assessed.reasons, ...(assessed.plan.kind === 'route' ? { agent: assessed.plan.agent } : { why: assessed.plan.why }) });
    recommendations.push(stored.recommendation);
  }
  return recommendations;
}

async function handoffProblem(deps: RerouterDeps, recommendation: Recommendation, ticket: WorkbenchTicket): Promise<string | undefined> {
  const evidence = capabilityOf(deps.db, ticket.id, { fingerprint: capabilityFingerprint(deps.capability), now: deps.now(), withEvidence: false });
  if (evidence.reason === 'stale_evidence' || evidence.reason === 'not_assessed') return 'the capability check is out of date; it is redone with the next triage pass';
  if (ticket.projectId !== recommendation.workbenchProject) return 'the ticket moved to another project';
  if (ticketTextFingerprint(ticket) !== recommendation.textFingerprint) return 'the ticket\'s text changed since it was checked';
  const assessed = assess(deps, ticket, false);
  if (assessed.fits) return 'a run can do it now';
  if (assessed.plan.kind === 'explain') return assessed.plan.explanation;
  if (assessed.plan.agent !== recommendation.agent) return `${recommendation.agent ?? 'the agent'} may no longer take it`;
  return deps.refuse(ticket);
}

function offerText(agent: string, reasons: readonly string[]): string {
  return [
    `Handed off by Bullpen to ${agent}: a Bullpen run cannot do this ticket (${reasons.join(', ')}).`,
    `- ${agent}: claim this ticket before you start. If another agent holds the claim, stop.`,
    '- This gives no approval of any kind. The project\'s own tests, review, approval and release checks all still apply, and so do any holds and dependencies.',
    '- To give it back, release the claim to Ready or Blocked and say why in a comment.',
    `- While the label ${rerouteLabel(agent)} is on it, Bullpen does not start this ticket. An unclaimed hand-off is taken back after a day.`,
  ].join('\n');
}

async function offerUnderClaim(deps: RerouterDeps, transfer: Transfer, recommendation: Recommendation, claimed: { claimToken: string; ticket: WorkbenchTicket }): Promise<string | undefined> {
  const { claimToken, ticket } = claimed;
  const problem = await handoffProblem(deps, recommendation, { ...ticket, status: READY, claimActive: false });
  if (problem !== undefined) return problem;
  await deps.workbench.updateTicket(transfer.ticket, ticket.version, { labels: [...ticket.labels, rerouteLabel(transfer.agent)] }, claimToken);
  await deps.workbench.comment(transfer.ticket, offerText(transfer.agent, recommendation.reasons), { type: 'note', to: transfer.agent });
  return undefined;
}

async function removeLabelUnderClaim(deps: RerouterDeps, ticket: string, claimToken: string): Promise<void> {
  const state = await deps.workbench.getTicketState(ticket);
  if (reroutedTo(state.ticket.labels) === undefined) return;
  await deps.workbench.updateTicket(ticket, state.ticket.version, { labels: withoutRerouteLabels(state.ticket.labels) }, claimToken);
}

async function undoOffer(deps: RerouterDeps, transfer: Transfer, claimToken: string, detail: string): Promise<void> {
  try {
    await removeLabelUnderClaim(deps, transfer.ticket, claimToken);
    await deps.workbench.release(transfer.ticket, claimToken, 'Bullpen could not finish handing this ticket off');
  } catch (error) {
    logError(deps, transfer.ticket, 'reroute_undo', error);
    startReturn(deps.db, transfer.id, 'failed', deps.redactor.redact(detail));
    return;
  }
  finish(deps, transfer, 'failed', deps.redactor.redact(detail));
}

function claimFailure(error: unknown): string {
  if (isWorkbenchUnreachable(error)) return `Workbench did not answer the claim: ${errorMessage(error)}`;
  return error instanceof WorkbenchError ? `Workbench refused the claim: ${error.message}` : errorMessage(error);
}

async function transfer(deps: RerouterDeps, recommendation: Recommendation, agent: string): Promise<void> {
  const reserved = reserveTransfer(deps.db, recommendation, agent, deps.now());
  if (reserved === undefined) {
    setWaitingOn(deps.db, recommendation.id, 'this ticket was already handed off as often as it may be in a week');
    return;
  }
  log(deps, reserved.ticket, { step: 'reserved', transfer: reserved.id, recommendation: recommendation.id, agent });
  let claimed: { claimToken: string; ticket: WorkbenchTicket };
  try {
    claimed = await deps.workbench.claim(reserved.ticket, TRANSFER_LEASE_SECONDS, `handing off to ${agent}`);
  } catch (error) {
    finish(deps, reserved, 'failed', deps.redactor.redact(claimFailure(error)));
    return;
  }
  const problem = await offerUnderClaim(deps, reserved, recommendation, claimed).catch((error: unknown) => errorMessage(error));
  if (problem !== undefined) {
    await undoOffer(deps, reserved, claimed.claimToken, problem);
    return;
  }
  moveTransfer(deps.db, reserved.id, 'offered', deps.now());
  log(deps, reserved.ticket, { step: 'offered', transfer: reserved.id, agent });
  try {
    await deps.workbench.release(reserved.ticket, claimed.claimToken, `handed off to ${agent}`);
  } catch (error) {
    logError(deps, reserved.ticket, 'reroute_release', error);
  }
}

async function tryTransfer(deps: RerouterDeps, recommendation: Recommendation, agent: string): Promise<boolean> {
  const state = await deps.workbench.getTicketState(recommendation.ticket);
  const ready = state.ticket.status === READY && state.claimActive !== true;
  const problem = ready ? await handoffProblem(deps, recommendation, state.ticket) : 'the ticket is no longer free to claim';
  setWaitingOn(deps.db, recommendation.id, problem === undefined ? undefined : deps.redactor.redact(problem));
  if (problem !== undefined) return false;
  await transfer(deps, recommendation, agent);
  return true;
}

async function explainOnTicket(deps: RerouterDeps, recommendation: Recommendation, explanation: string): Promise<boolean> {
  if (recommendation.explainedAt !== undefined) return false;
  markExplained(deps.db, recommendation.id, deps.now());
  return tryComment(deps, recommendation.ticket, `A Bullpen run cannot do this ticket (${recommendation.reasons.join(', ')}), and Bullpen did not hand it to another agent. ${explanation}`);
}

async function act(deps: RerouterDeps, recommendations: readonly Recommendation[]): Promise<void> {
  const gate = rerouteGate(deps.db, weeklyCapabilityReport(deps.db, capabilityFingerprint(deps.capability), deps.now()), deps.now());
  const closed = gate.open ? undefined : gate.reason;
  let writes = 0;
  for (const recommendation of recommendations) {
    if (writes >= MAX_WRITES_PER_TICK) return;
    if (await actGuarded(deps, recommendation, closed)) writes += 1;
  }
}

async function actGuarded(deps: RerouterDeps, recommendation: Recommendation, gateClosed: string | undefined): Promise<boolean> {
  try {
    return await actOn(deps, recommendation, gateClosed);
  } catch (error) {
    logError(deps, recommendation.ticket, 'reroute_transfer', error);
    return true;
  }
}

async function actOn(deps: RerouterDeps, recommendation: Recommendation, gateClosed: string | undefined): Promise<boolean> {
  const { agent, explanation } = recommendation;
  if (agent === undefined) return explanation === undefined ? false : explainOnTicket(deps, recommendation, explanation);
  if (gateClosed === undefined) return tryTransfer(deps, recommendation, agent);
  setWaitingOn(deps.db, recommendation.id, gateClosed);
  return false;
}

export function createRerouter(deps: RerouterDeps): (listed: readonly ProjectTickets[]) => Promise<void> {
  let running = false;
  const tick = async (listed: readonly ProjectTickets[]): Promise<void> => {
    await followTransfers(deps);
    if (deps.settings.mode === 'off') return;
    await compareWithOutcomes(deps, listed);
    const recommendations = recommend(deps, listed);
    if (deps.settings.mode === 'on') await act(deps, recommendations);
  };
  return async (listed) => {
    if (running) return;
    running = true;
    try {
      await tick(listed);
    } finally {
      running = false;
    }
  };
}
