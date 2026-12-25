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
import { hasHumanHold, isTrustedCreatorStart } from '../trusted-start.js';
import { hasOpenTicketStart } from '../store/ticket-starts.js';
import { SELF_START_GRANTS, hasRecordedDenial, selfStartWindowAllows } from './self-start-window.js';
import { refuseUnapprovedExternalTicket, ticketFingerprint } from '../triage/approval.js';
import { refuseUntriagedTicket } from '../triage/events.js';
import { capabilityRefusal, preflightTicket } from '../triage/preflight.js';
import { TRIAGE_EVERY_TICKET_SINCE } from '../triage/select.js';
import { isSubscriptionUsageRefusal } from '../usage/failover.js';
import { areStartsPaused } from '../usage/live-limits.js';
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
  version?: number;
  start?: { fingerprint: string; status: StartStatus; trusted?: true; selfWindow?: true };
}

export interface ReadyCandidateDeps {
  db: DatabaseSync;
  writeBlocks?: boolean;
  projects: ProjectConfig[];
  workbench: WorkbenchClient;
  supervisor: Pick<Supervisor, 'activeRuns' | 'apiCreditReady'>;
  pacer: Pick<Pacer, 'admit'>;
  hasKegToken: HasKegToken;
  now: () => Date;
  selfTrustedCreators: string[];
  authCutover: () => Promise<AuthCutover>;
  ticketStarts: TicketStartGate;
  trustedStarts?: boolean;
  runLimits?: RunLimits;
}

export function runCeilingNow(deps: Pick<ReadyCandidateDeps, 'db' | 'now' | 'runLimits'>): number {
  return currentRunCeiling(deps.db, deps.now(), deps.runLimits);
}

export function isOrderable(ticket: Pick<WorkbenchTicket, 'labels'>): boolean {
  return !isHumanOnlyTicket(ticket);
}

export function mayInferOrdering(ticket: WorkbenchTicket, projects: readonly ProjectConfig[]): boolean {
  return isOrderable(ticket) && protectedUnblockRefusal(ticket, projects) === undefined;
}

function byPriority(a: WorkbenchTicket, b: WorkbenchTicket): number {
  return a.priority - b.priority;
}

function withDispatchPriority(project: ProjectConfig, ticket: WorkbenchTicket): WorkbenchTicket {
  return { ...ticket, priority: dispatchPriorityOf(project, ticket.priority) };
}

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

async function blockForStoppingLabel(deps: ReadyCandidateDeps, ticket: WorkbenchTicket, reason: string): Promise<void> {
  const label = stoppingLabel(ticket);
  if (label === undefined || ticket.claimActive || protectedUnblockRefusal(ticket, deps.projects) !== undefined) return;
  try {
    await deps.workbench.updateTicket(ticket.id, ticket.version, { status: 'blocked', blocker: stoppingBlocker(label, reason) });
  } catch (error) {
    const kind = error instanceof Error ? error.name : 'unknown error';
    console.error(`bullpen: could not show ${ticket.id} as blocked on ${label} (${kind}); it stays refused`);
  }
}

async function refusalBeforeDirective(
  deps: ReadyCandidateDeps, project: ProjectConfig, ticket: WorkbenchTicket, openSubtickets: readonly string[], cutoverOnce: CutoverOnce,
): Promise<string | undefined> {
  const labelRefusal = refuseLabelledTicket(ticket);
  if (labelRefusal !== undefined) {
    if (deps.writeBlocks === true) await blockForStoppingLabel(deps, ticket, labelRefusal);
    return labelRefusal;
  }
  const humanRefusal = refuseSupervisedStart(project, ticket);
  if (humanRefusal !== undefined) return humanRefusal;
  return (await policyRefusal(deps, project.name, ticket, openSubtickets, cutoverOnce))
    ?? capabilityRefusal(preflightTicket(ticket, project, deps.projects, isProtectedProject(project)));
}

type PolicyDeps = Pick<ReadyCandidateDeps, 'db' | 'projects' | 'selfTrustedCreators' | 'now'>;

async function policyRefusal(
  deps: PolicyDeps, projectName: string, ticket: WorkbenchTicket, openSubtickets: readonly string[], cutoverOnce: CutoverOnce,
): Promise<string | undefined> {
  const selfRefusal = refuseUntrustedSelfTicket(ticket, projectName, deps.projects, deps.selfTrustedCreators, await cutoverOnce());
  if (selfRefusal !== undefined) return selfRefusal;
  const externalRefusal = refuseUnapprovedExternalTicket(deps.db, ticket, await cutoverOnce(), deps.selfTrustedCreators);
  if (externalRefusal !== undefined) return externalRefusal;
  return refuseUnclaimableTicket(ticket, openSubtickets, inferredWaitsOf(deps.db, ticket.id)) ?? refuseRepeatClaimFailure(deps.db, ticket, deps.now()) ?? refuseHeldTicket(deps.db, ticket.id, deps.now())
    ?? refuseUntriagedTicket(deps.db, ticket, deps.now(), TRIAGE_EVERY_TICKET_SINCE);
}

export type HandoffCheckDeps = PolicyDeps & Pick<ReadyCandidateDeps, 'workbench' | 'authCutover'>;

export async function refuseHandoff(deps: HandoffCheckDeps, ticket: WorkbenchTicket): Promise<string | undefined> {
  const labelRefusal = refuseLabelledTicket(ticket);
  if (labelRefusal !== undefined) return labelRefusal;
  if (hasHumanHold(ticket)) return 'ticket has a label that keeps it for Kevin, or its labels cannot be read';
  if (areStartsPaused(deps.db)) return 'automatic starts are paused';
  const inactive = (await deps.workbench.listProjects()).some((project) => project.id === ticket.projectId && project.status !== 'active');
  if (inactive) return `Workbench project ${ticket.projectId} is paused or archived`;
  const subtickets = (await openSubticketsOf(deps.workbench, ticket.projectId, [ticket])).get(ticket.id.toUpperCase()) ?? [];
  const refusal = await policyRefusal(deps, ticket.projectId, ticket, subtickets, deps.authCutover);
  if (refusal !== undefined) return refusal;
  const directive = resolveDispatchDirective(deps.db, ticket, undefined);
  if (!directive.ok) return directive.reason;
  if (getDirective(deps.db, directive.directiveId)?.active !== true) return INACTIVE_DIRECTIVE_REASON;
  return isAutoDispatchCapped(deps.db, ticket.id, deps.now(), ticket.version) ? AUTO_CAP_REASON : undefined;
}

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
  if (getDirective(deps.db, directive.directiveId)?.active !== true) return refused(base, directive.directiveId, INACTIVE_DIRECTIVE_REASON);
  if (isAutoDispatchCapped(deps.db, ticket.id, deps.now(), ticket.version)) {
    return { ...base, directiveId: directive.directiveId, verdict: 'capped', reason: AUTO_CAP_REASON };
  }
  const prototypeRefusal = refuseEditedPrototypeTicket(deps.db, ticket) ?? refusePrototypeStart(deps.db, project, ticket.id, [...busy], deps.projects);
  if (prototypeRefusal !== undefined) return refused(base, directive.directiveId, prototypeRefusal);
  const trusted = (deps.trustedStarts === true || project.workbenchProject === 'bench') && isTrustedCreatorStart(ticket);
  const realStatus = isProtectedProject(project) ? await deps.ticketStarts.status(ticket) : undefined;
  const selfWindow = project.name === SELF_PROJECT && realStatus === 'unasked' && windowAllowsTicket(deps.db, ticket, realStatus, deps.now())
    && !(await deps.ticketStarts.deniedOrWaitingAtKeg(ticket.id));
  const start = isProtectedProject(project) && realStatus !== undefined ? { fingerprint: ticketFingerprint(ticket), status: selfWindow ? 'approved' as const : realStatus, ...(trusted ? { trusted: true as const } : {}), ...(selfWindow ? { selfWindow: true as const } : {}) } : undefined;
  const passed = { ...base, directiveId: directive.directiveId, ...(start === undefined ? {} : { start }) };
  if (start !== undefined && start.status !== 'approved') return { ...passed, verdict: 'refused', reason: START_UNAPPROVED_REASON };
  const decision = await admitOnce(ticket.priority);
  return decision.allow ? { ...passed, verdict: 'admissible' } : { ...passed, verdict: 'refused', reason: pacerReason(decision) };
}

export const REPO_BUSY_REASON = 'repo_busy';

export async function readyP0Tickets(workbench: Pick<WorkbenchClient, 'listReady'>, project: ProjectConfig): Promise<string[]> {
  return (await workbench.listReady(project.workbenchProject)).filter((ticket) => dispatchPriorityOf(project, ticket.priority) === 0).map((ticket) => ticket.id);
}

export async function readyCandidates(deps: ReadyCandidateDeps, only?: string[], onSkipped: (project: ProjectConfig, reason: string) => void = () => undefined): Promise<ReadyCandidate[]> {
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

  const paused = pausedGithubSecrets(deps.db, deps.now());
  const authPaused = (project: ProjectConfig): boolean => paused.length > 0 && pauseCovers(paused, githubSecretsUsedBy(project));
  const selected = deps.projects.filter((project) => only === undefined || only.includes(project.name));
  if (deps.projects.every(authPaused)) {
    for (const project of selected) onSkipped(project, 'github_auth_paused');
    return [];
  }
  const inactive = await inactiveWorkbenchProjects(deps.workbench);
  const candidates: ReadyCandidate[] = [];
  const skipReason = async (project: ProjectConfig): Promise<string | undefined> => {
    if (repoFull(project.name, running, runCeiling)) return REPO_BUSY_REASON;
    if (authPaused(project)) return 'github_auth_paused';
    if (inactive.has(project.workbenchProject)) return 'workbench_project_inactive';
    return project.deploy.kind === 'keg' && !(await deps.hasKegToken(project.deploy.kegService)) ? 'no_keg_token' : undefined;
  };
  for (const project of selected) {
    const skipped = await skipReason(project);
    if (skipped !== undefined) {
      onSkipped(project, skipped);
      continue;
    }
    const tickets = (await deps.workbench.listReady(project.workbenchProject)).map((ticket) => withDispatchPriority(project, ticket)).sort(byPriority);
    const children = await openSubticketsOf(deps.workbench, project.workbenchProject, tickets);
    for (const ticket of tickets) candidates.push(await candidateFor(deps, project, ticket, busy, children.get(ticket.id.toUpperCase()) ?? [], cutoverOnce, admitOnce));
  }
  return candidates.sort((a, b) => a.priority - b.priority);
}
