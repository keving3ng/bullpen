import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { dispatchPriorityOf } from '../config.js';
import type { ProjectConfig } from '../config.js';
import { githubSecretsUsedBy, pauseCovers, pausedGithubSecrets } from '../coordinator/credential-pause.js';
import type { Supervisor } from '../coordinator/supervisor.js';
import type { AuthCutover } from '../creator-auth.js';
import { getDirective } from '../directives.js';
import { AUTO_CAP_REASON, SELF_PROJECT, isAutoDispatchCapped, isHumanOnlyTicket, protectedUnblockRefusal, isProtectedProject, openSubticketsOf, refuseSupervisedStart, refuseLabelledTicket, stoppingBlocker, stoppingLabel, refuseRepeatClaimFailure, refuseUnclaimableTicket, refuseUntrustedSelfTicket, resolveDispatchDirective } from '../dispatch-authority.js';
import { inferredWaitsOf } from '../store/inferred-edges.js';
import { refuseEditedPrototypeTicket } from '../prototypes/approval.js';
import { refusePrototypeStart } from '../prototypes/budget.js';
import { refuseHeldTicket } from '../holds.js';
import type { HasKegToken } from '../keg-token-presence.js';
import { START_UNAPPROVED_REASON } from '../ticket-starts.js';
import type { StartStatus, TicketStartGate } from '../ticket-starts.js';
import { isTrustedCreatorStart } from '../trusted-start.js';
import { hasOpenTicketStart } from '../store/ticket-starts.js';
import { SELF_START_GRANTS, hasRecordedDenial, selfStartWindowAllows } from './self-start-window.js';
import { refuseUnapprovedExternalTicket, ticketFingerprint } from '../triage/approval.js';
import { refuseUntriagedTicket } from '../triage/events.js';
import { capabilityRefusal, preflightTicket } from '../triage/preflight.js';
import { TRIAGE_EVERY_TICKET_SINCE } from '../triage/select.js';
import { isSubscriptionUsageRefusal } from '../usage/failover.js';
import { currentRunCeiling } from '../usage/pacer.js';
import type { Pacer, PacerDecision, RunLimits } from '../usage/pacer.js';
import { repoFull } from '../repo-limit.js';

const INACTIVE_DIRECTIVE_REASON = 'inactive_directive';

export type CandidateVerdict = 'admissible' | 'refused' | 'capped';

export interface ReadyCandidate {
  project: string;
  ticket: string;
  title: string;
  priority: number;
  directiveId: number | undefined;
  verdict: CandidateVerdict;
  reason?: string;
  /** The ticket's Workbench version when listed: a later version resets the autonomous cap (BULLPEN-54). Absent in older snapshots. */
  version?: number;
  /**
   * Protected projects only (BULLPEN-74), on a ticket that passed every check but the pacer: Kevin's keg-stamper
   * decision on the text with this fingerprint.
   */
  start?: { fingerprint: string; status: StartStatus; /** BULLPEN-126: set for Workbench or with BULLPEN_TRUSTED_STARTS on, for a ticket Keg approves without a tap. */ trusted?: true; /** BULLPEN-326: started in the sprint window without a keg-stamper approval. */ selfWindow?: true };
}

export interface ReadyCandidateDeps {
  db: DatabaseSync;
  projects: ProjectConfig[];
  workbench: WorkbenchClient;
  /** `apiCreditReady` (BULLPEN-159): a usage refusal is admissible when the start can run on the plan's API credit. */
  supervisor: Pick<Supervisor, 'activeRuns' | 'apiCreditReady'>;
  pacer: Pick<Pacer, 'admit'>;
  /**
   * Whether a dispatch for the project could get a Keg credential (per-service token, or minter token
   * and the service opted in); a project without one is skipped entirely.
   */
  hasKegToken: HasKegToken;
  now: () => Date;
  /** BULLPEN_SELF_TRUSTED_CREATORS: extra Workbench creators trusted for Bullpen self-improvement tickets. */
  selfTrustedCreators: string[];
  /** Workbench's auth cutover (BENCH-85) for the self-ticket trust check; never throws (src/creator-auth.ts). */
  authCutover: () => Promise<AuthCutover>;
  /** Kevin's keg-stamper decisions on starting protected projects' tickets (BULLPEN-74). */
  ticketStarts: TicketStartGate;
  /** BULLPEN_TRUSTED_STARTS=on (BULLPEN-126). Absent or false: starts are asked one at a time per project, as before. */
  trustedStarts?: boolean;
  /** BULLPEN-305: the run ceilings; absent: DEFAULT_RUN_LIMITS. */
  runLimits?: RunLimits;
}

export function runCeilingNow(deps: Pick<ReadyCandidateDeps, 'db' | 'now' | 'runLimits'>): number {
  return currentRunCeiling(deps.db, deps.now(), deps.runLimits);
}

/** BULLPEN-318: a human-step or human-only ticket is never started, so it takes no part in inferred ordering. */
export function isOrderable(ticket: Pick<WorkbenchTicket, 'labels'>): boolean {
  return !isHumanOnlyTicket(ticket);
}

/**
 * BULLPEN-318: whether the ordering pass may add an inferred dependency to this ticket: never to a ticket of a
 * protected project Bullpen cannot edit (Workbench, kegclaude); Bullpen's own tickets are the exception, as for the
 * dependency sweep (protectedUnblockRefusal).
 */
export function mayInferOrdering(ticket: WorkbenchTicket, projects: readonly ProjectConfig[]): boolean {
  return isOrderable(ticket) && protectedUnblockRefusal(ticket, projects) === undefined;
}

/** Lowest number first; Array.sort is stable, so Workbench's own order (oldest first) holds within a priority. */
function byPriority(a: WorkbenchTicket, b: WorkbenchTicket): number {
  return a.priority - b.priority;
}

/** A docs project's tickets are offered and paced as P3 (dispatchPriorityOf), so code work goes first. */
function withDispatchPriority(project: ProjectConfig, ticket: WorkbenchTicket): WorkbenchTicket {
  return { ...ticket, priority: dispatchPriorityOf(project, ticket.priority) };
}

/**
 * Workbench project ids whose status is not active. If the project list cannot be read, nothing is skipped here:
 * Workbench still refuses the claim of a paused project's ticket, and the supervisor treats that as a skip.
 */
export async function inactiveWorkbenchProjects(workbench: Pick<WorkbenchClient, 'listProjects'>): Promise<Set<string>> {
  try {
    return new Set((await workbench.listProjects()).filter((project) => project.status !== 'active').map((project) => project.id));
  } catch {
    return new Set();
  }
}

function windowAllowsTicket(db: DatabaseSync, ticket: WorkbenchTicket, status: StartStatus, now: Date): boolean {
  try {
    return selfStartWindowAllows(SELF_START_GRANTS, { ...ticket, id: ticket.id, digest: ticketFingerprint(ticket), status, denied: hasRecordedDenial(db, ticket.id), openRequest: hasOpenTicketStart(db, ticket.id) }, now);
  } catch {
    return false;
  }
}

function pacerReason(decision: PacerDecision): string {
  return decision.allow ? '' : decision.reason;
}

/**
 * The pacer's verdict, except that a usage refusal reads as admissible when the start could run on the plan's API
 * credit (BULLPEN-159): the heartbeat then starts it, and the supervisor checks everything again.
 */
async function admitWithFailover(deps: ReadyCandidateDeps, priority: number): Promise<PacerDecision> {
  const decision = await deps.pacer.admit({ priority, activeRuns: deps.supervisor.activeRuns().length });
  if (decision.allow || !isSubscriptionUsageRefusal(decision.reason)) return decision;
  return (await deps.supervisor.apiCreditReady(priority)) ? { allow: true, band: decision.band } : decision;
}

type CandidateBase = Pick<ReadyCandidate, 'project' | 'ticket' | 'title' | 'priority' | 'version'>;
type CutoverOnce = () => Promise<AuthCutover>;
type AdmitOnce = (priority: number) => Promise<PacerDecision>;

function refused(base: CandidateBase, directiveId: number | undefined, reason: string): ReadyCandidate {
  return { ...base, directiveId, verdict: 'refused', reason };
}

/** The first refusal that needs no directive, in the order the dispatch guard checks them. */
async function blockForStoppingLabel(deps: ReadyCandidateDeps, ticket: WorkbenchTicket, reason: string): Promise<void> {
  const label = stoppingLabel(ticket);
  if (label === undefined || ticket.claimActive || protectedUnblockRefusal(ticket, deps.projects) !== undefined) return;
  try {
    await deps.workbench.updateTicket(ticket.id, ticket.version, { status: 'blocked', blocker: stoppingBlocker(label, reason) });
  } catch (error) {
    // The refusal still stands; a failed write must not stop dispatch for the other tickets.
    const kind = error instanceof Error ? error.name : 'unknown error';
    console.error(`bullpen: could not show ${ticket.id} as blocked on ${label} (${kind}); it stays refused`);
  }
}

/** The block is only the visible reason: a labelled ticket is refused before any run, and Workbench returns it to Ready on removal. */
async function refusalBeforeDirective(
  deps: ReadyCandidateDeps, project: ProjectConfig, ticket: WorkbenchTicket, openSubtickets: readonly string[], cutoverOnce: CutoverOnce,
): Promise<string | undefined> {
  const labelRefusal = refuseLabelledTicket(ticket);
  if (labelRefusal !== undefined) {
    await blockForStoppingLabel(deps, ticket, labelRefusal);
    return labelRefusal;
  }
  const humanRefusal = refuseSupervisedStart(project, ticket);
  if (humanRefusal !== undefined) return humanRefusal;
  const selfRefusal = refuseUntrustedSelfTicket(ticket, project.name, deps.projects, deps.selfTrustedCreators, await cutoverOnce());
  if (selfRefusal !== undefined) return selfRefusal;
  const externalRefusal = refuseUnapprovedExternalTicket(deps.db, ticket, await cutoverOnce(), deps.selfTrustedCreators);
  if (externalRefusal !== undefined) return externalRefusal;
  return refuseUnclaimableTicket(ticket, openSubtickets, inferredWaitsOf(deps.db, ticket.id)) ?? refuseRepeatClaimFailure(deps.db, ticket, deps.now()) ?? refuseHeldTicket(deps.db, ticket.id, deps.now())
    ?? refuseUntriagedTicket(deps.db, ticket, deps.now(), TRIAGE_EVERY_TICKET_SINCE)
    // BULLPEN-203: a ticket a run cannot do (by its text against the project's config) is not started; the reason names the route.
    ?? capabilityRefusal(preflightTicket(ticket, project, deps.projects, isProtectedProject(project)));
}

/** One ready ticket's verdict: refused or capped with the reason, or admissible when the pacer allows it. */
async function candidateFor(
  deps: ReadyCandidateDeps,
  project: ProjectConfig,
  ticket: WorkbenchTicket,
  busy: Set<string>,
  openSubtickets: readonly string[],
  cutoverOnce: CutoverOnce,
  admitOnce: AdmitOnce,
): Promise<ReadyCandidate> {
  const base = { project: project.name, ticket: ticket.id, title: ticket.title, priority: ticket.priority, version: ticket.version };
  const earlyRefusal = await refusalBeforeDirective(deps, project, ticket, openSubtickets, cutoverOnce);
  if (earlyRefusal !== undefined) return refused(base, undefined, earlyRefusal);
  const directive = resolveDispatchDirective(deps.db, ticket, undefined);
  if (!directive.ok) return refused(base, undefined, directive.reason);
  // The same check the dispatch guard makes, so a revoked #0 or revoked standing rule is never offered.
  if (getDirective(deps.db, directive.directiveId)?.active !== true) return refused(base, directive.directiveId, INACTIVE_DIRECTIVE_REASON);
  if (isAutoDispatchCapped(deps.db, ticket.id, deps.now(), ticket.version)) {
    return { ...base, directiveId: directive.directiveId, verdict: 'capped', reason: AUTO_CAP_REASON };
  }
  const prototypeRefusal = refuseEditedPrototypeTicket(deps.db, ticket) ?? refusePrototypeStart(deps.db, project, ticket.id, [...busy], deps.projects);
  if (prototypeRefusal !== undefined) return refused(base, directive.directiveId, prototypeRefusal);
  const trusted = (deps.trustedStarts === true || project.workbenchProject === 'bench') && isTrustedCreatorStart(ticket);
  const realStatus = isProtectedProject(project) ? await deps.ticketStarts.status(ticket) : undefined;
  // BULLPEN-330: Keg's list is read last, so an older request denied or still open at Keg (answer not applied yet) refuses the window.
  const selfWindow = project.name === SELF_PROJECT && realStatus === 'unasked' && windowAllowsTicket(deps.db, ticket, realStatus, deps.now())
    && !(await deps.ticketStarts.deniedOrWaitingAtKeg(ticket.id));
  const start = isProtectedProject(project) && realStatus !== undefined ? { fingerprint: ticketFingerprint(ticket), status: selfWindow ? 'approved' as const : realStatus, ...(trusted ? { trusted: true as const } : {}), ...(selfWindow ? { selfWindow: true as const } : {}) } : undefined;
  const passed = { ...base, directiveId: directive.directiveId, ...(start === undefined ? {} : { start }) };
  if (start !== undefined && start.status !== 'approved') return { ...passed, verdict: 'refused', reason: START_UNAPPROVED_REASON };
  const decision = await admitOnce(ticket.priority);
  return decision.allow ? { ...passed, verdict: 'admissible' } : { ...passed, verdict: 'refused', reason: pacerReason(decision) };
}

/**
 * Ready tickets of each idle project, most urgent first, each with its directive resolution and the
 * pacer's verdict. Decision 3 as amended by BULLPEN-52: the heartbeat starts the top admissible
 * ticket of each idle repo when it is under directive #0 (on every beat and after every run end, in
 * every band) and tells Leon; Leon chooses among the rest and can stop what was started.
 * A protected project's ticket is admissible only once Kevin approved its start in keg-stamper (BULLPEN-74).
 * The pacer is asked once per priority per call (its answer depends on priority and the active-run
 * count, not the ticket), which also keeps `usage_resume` logging to one per call.
 */
export async function readyCandidates(deps: ReadyCandidateDeps, only?: string[]): Promise<ReadyCandidate[]> {
  const running = deps.supervisor.activeRuns().map((run) => run.project);
  const busy = new Set(running);
  const runCeiling = runCeilingNow(deps);
  const verdicts = new Map<number, PacerDecision>();
  const admitOnce = async (priority: number): Promise<PacerDecision> => {
    const cached = verdicts.get(priority);
    if (cached !== undefined) return cached;
    const decision = await admitWithFailover(deps, priority);
    verdicts.set(priority, decision);
    return decision;
  };

  let cutover: AuthCutover | undefined;
  const cutoverOnce = async (): Promise<AuthCutover> => (cutover ??= await deps.authCutover());

  // BULLPEN-133: GitHub rejected a token a moment ago; starts that use it would fail the same way, so none is tried.
  // BULLPEN-162: per secret: a dead project token holds only the projects whose runs use it.
  const paused = pausedGithubSecrets(deps.db, deps.now());
  const authPaused = (project: ProjectConfig): boolean => paused.length > 0 && pauseCovers(paused, githubSecretsUsedBy(project));
  if (deps.projects.every(authPaused)) return [];
  const inactive = await inactiveWorkbenchProjects(deps.workbench);
  const candidates: ReadyCandidate[] = [];
  for (const project of deps.projects) {
    if (only !== undefined && !only.includes(project.name)) continue;
    if (repoFull(project.name, running, runCeiling)) continue;
    if (authPaused(project)) continue;
    // BULLPEN-131: a paused or archived Workbench project is left alone, as Workbench's own queue does.
    if (inactive.has(project.workbenchProject)) continue;
    // Before Workbench and the pacer: a run for this project would fail at setup and block the ticket.
    if (project.deploy.kind === 'keg' && !(await deps.hasKegToken(project.deploy.kegService))) continue;
    const tickets = (await deps.workbench.listReady(project.workbenchProject)).map((ticket) => withDispatchPriority(project, ticket)).sort(byPriority);
    const children = await openSubticketsOf(deps.workbench, project.workbenchProject, tickets);
    for (const ticket of tickets) candidates.push(await candidateFor(deps, project, ticket, busy, children.get(ticket.id.toUpperCase()) ?? [], cutoverOnce, admitOnce));
  }
  return candidates.sort((a, b) => a.priority - b.priority);
}
