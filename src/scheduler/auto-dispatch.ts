import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { dispatchPriorityOf } from '../config.js';
import type { ProjectConfig } from '../config.js';
import { githubSecretsUsedBy, pauseCovers, pausedGithubSecrets } from '../coordinator/credential-pause.js';
import type { Supervisor } from '../coordinator/supervisor.js';
import type { AuthCutover } from '../creator-auth.js';
import { getDirective } from '../directives.js';
import { AUTO_CAP_REASON, isAutoDispatchCapped, READY_QUEUE_DIRECTIVE_ID, isProtectedProject, openSubticketsOf, refuseHumanOnlyTicket, refuseRepeatClaimFailure, refuseUnclaimableTicket, refuseUntrustedSelfTicket, resolveDispatchDirective } from '../dispatch-authority.js';
import { refuseEditedPrototypeTicket } from '../prototypes/approval.js';
import { refusePrototypeStart } from '../prototypes/budget.js';
import { refuseHeldTicket } from '../holds.js';
import type { HasKegToken } from '../keg-token-presence.js';
import { START_UNAPPROVED_REASON } from '../ticket-starts.js';
import type { StartStatus, TicketStartGate } from '../ticket-starts.js';
import { isTrustedCreatorStart } from '../trusted-start.js';
import { refuseUnapprovedExternalTicket, ticketFingerprint } from '../triage/approval.js';
import { refuseUntriagedTicket } from '../triage/events.js';
import { TRIAGE_EVERY_TICKET_SINCE } from '../triage/select.js';
import { isSubscriptionUsageRefusal } from '../usage/failover.js';
import type { Pacer, PacerDecision } from '../usage/pacer.js';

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
  start?: { fingerprint: string; status: StartStatus; /** BULLPEN-126: set for Workbench or with BULLPEN_TRUSTED_STARTS on, for a ticket Keg approves without a tap. */ trusted?: true };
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
async function inactiveWorkbenchProjects(workbench: Pick<WorkbenchClient, 'listProjects'>): Promise<Set<string>> {
  try {
    return new Set((await workbench.listProjects()).filter((project) => project.status !== 'active').map((project) => project.id));
  } catch {
    return new Set();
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
async function refusalBeforeDirective(
  deps: ReadyCandidateDeps, project: ProjectConfig, ticket: WorkbenchTicket, openSubtickets: readonly string[], cutoverOnce: CutoverOnce,
): Promise<string | undefined> {
  const humanRefusal = refuseHumanOnlyTicket(ticket);
  if (humanRefusal !== undefined) return humanRefusal;
  const selfRefusal = refuseUntrustedSelfTicket(ticket, project.name, deps.projects, deps.selfTrustedCreators, await cutoverOnce());
  if (selfRefusal !== undefined) return selfRefusal;
  const externalRefusal = refuseUnapprovedExternalTicket(deps.db, ticket, await cutoverOnce(), deps.selfTrustedCreators);
  if (externalRefusal !== undefined) return externalRefusal;
  return refuseUnclaimableTicket(ticket, openSubtickets) ?? refuseRepeatClaimFailure(deps.db, ticket, deps.now()) ?? refuseHeldTicket(deps.db, ticket.id, deps.now())
    ?? refuseUntriagedTicket(deps.db, ticket, deps.now(), TRIAGE_EVERY_TICKET_SINCE);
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
  const start = isProtectedProject(project) ? { fingerprint: ticketFingerprint(ticket), status: await deps.ticketStarts.status(ticket), ...(trusted ? { trusted: true as const } : {}) } : undefined;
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
  const busy = new Set(deps.supervisor.activeRuns().map((run) => run.project));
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
    if (busy.has(project.name)) continue;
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

/**
 * BULLPEN-198: the checks before "Start now" on Tess's question about a ticket from outside starts it (the tap has
 * already moved it to Ready with Kevin's approval). The ones of Leon's dispatch that still apply to an approved ticket
 * Kevin starts himself: human-only labels, the protected-project creator rule and holds. The caller
 * (src/triage/start-now.ts) then dispatches; the supervisor applies the pacer, the directive guard, the repo lock and
 * the claim.
 */
export interface StartNowCheckDeps {
  db: DatabaseSync;
  projects: readonly ProjectConfig[];
  selfTrustedCreators: readonly string[];
  authCutover: () => Promise<AuthCutover>;
  now: () => Date;
}

export type StartNowCheck =
  | { ok: true; project: string; directiveId: number }
  | { ok: false; reason: string };

export async function checkStartNow(deps: StartNowCheckDeps, ticket: WorkbenchTicket): Promise<StartNowCheck> {
  const project = deps.projects.find((candidate) => candidate.workbenchProject === ticket.projectId);
  if (project === undefined) return { ok: false, reason: 'it is not in a managed project' };
  const reason = refuseHumanOnlyTicket(ticket)
    ?? refuseUntrustedSelfTicket(ticket, project.name, [...deps.projects], deps.selfTrustedCreators, await deps.authCutover())
    ?? refuseHeldTicket(deps.db, ticket.id, deps.now());
  return reason === undefined ? { ok: true, project: project.name, directiveId: READY_QUEUE_DIRECTIVE_ID } : { ok: false, reason };
}
