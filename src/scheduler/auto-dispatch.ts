import type { DatabaseSync } from 'node:sqlite';
import type { TicketInformation, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { dispatchPriorityOf } from '../config.js';
import type { ProjectConfig } from '../config.js';
import { githubSecretsUsedBy, pauseCovers, pausedGithubSecrets } from '../coordinator/credential-pause.js';
import type { Supervisor } from '../coordinator/supervisor.js';
import { creatorNameBelievable } from '../creator-auth.js';
import type { AuthCutover } from '../creator-auth.js';
import { getDirective } from '../directives.js';
import { AUTO_CAP_REASON, isAutoDispatchCapped, isHumanOnlyTicket, protectedUnblockRefusal, isProtectedProject, openSubticketsOf, refuseSupervisedStart, refuseLabelledTicket, stoppingBlocker, stoppingLabel, refuseRepeatClaimFailure, refuseUnclaimableTicket, refuseUntrustedSelfTicket, resolveDispatchDirective, refuseHeldProject, needsStartApproval, SELF_TRUSTED_CREATORS } from '../dispatch-authority.js';
import { inferredWaitsOf } from '../store/inferred-edges.js';
import { refuseEditedPrototypeTicket } from '../prototypes/approval.js';
import { refusePrototypeStart } from '../prototypes/budget.js';
import { refuseHeldTicket } from '../holds.js';
import type { HasKegToken } from '../keg-token-presence.js';
import { START_UNAPPROVED_REASON } from '../ticket-starts.js';
import type { StartStatus, TicketStartGate } from '../ticket-starts.js';
import { hasHumanHold, isTrustedCreatorStart } from '../trusted-start.js';
import { checkFailedRecently, isReviewerFiled, recordedVerdict, ruleAllowsClaim, ruleCovers, selfStartProjectOf } from './self-start-rule.js';
import { CHECK_FAILED_HOLD, startHeldBy } from './start-hold.js';
import type { SelfStartCheck } from './self-start-rule.js';
import { refuseUnapprovedExternalTicket, ticketFingerprint } from '../triage/approval.js';
import { refuseUntriagedTicket } from '../triage/events.js';
import { capabilityRefusal, preflightTicket } from '../triage/preflight.js';
import { TRIAGE_EVERY_TICKET_SINCE } from '../triage/select.js';
import { isSubscriptionUsageRefusal } from '../usage/failover.js';
import { areStartsPaused } from '../usage/live-limits.js';
import { currentRunCeiling } from '../usage/pacer.js';
import type { Pacer, PacerDecision, RunLimits } from '../usage/pacer.js';
import { localRuns, repoFull } from '../repo-limit.js';
import { writeStoppingBlock } from './stopping-block.js';
import { changedSinceUndoneRun } from './retry-wait.js';
import type { Redactor } from '../store/redact.js';

const INACTIVE_DIRECTIVE_REASON = 'inactive_directive';

export type CandidateVerdict = 'admissible' | 'refused' | 'capped';

export interface ReadyCandidate {
  project: string;
  ticket: string;
  title: string;
  priority: number;
  score?: number;
  directiveId: number | undefined;
  verdict: CandidateVerdict;
  reason?: string;
  version?: number;
  held?: true;
  changedSinceRun?: true;
  notStarted?: string;
  onBeckwith?: true;
  start?: { fingerprint: string; status: StartStatus; trusted?: true; selfStart?: true; reviewerFiled?: true };
}

export interface ReadyCandidateDeps {
  db: DatabaseSync;
  redactor: Redactor;
  writeBlocks?: boolean;
  projects: ProjectConfig[];
  workbench: WorkbenchClient;
  supervisor: Pick<Supervisor, 'activeRuns' | 'apiCreditReady'> & Partial<Pick<Supervisor, 'beckwithTargetFor'>>;
  pacer: Pick<Pacer, 'admit'>;
  hasKegToken: HasKegToken;
  now: () => Date;
  selfTrustedCreators: string[];
  authCutover: () => Promise<AuthCutover>;
  ticketStarts: TicketStartGate;
  trustedStarts?: boolean;
  selfStartCheck?: SelfStartCheck;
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

export function byPriorityThenScore(a: Pick<WorkbenchTicket, 'priority' | 'score'>, b: Pick<WorkbenchTicket, 'priority' | 'score'>): number {
  return a.priority - b.priority || (b.score ?? 0) - (a.score ?? 0);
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

export const MAX_START_CHECKS = 5;
export const START_UNCHECKED_REASON = 'waiting for the check that decides whether it may start without Kevin';

interface CheckRound {
  left: number;
  failed: boolean;
}

type RuleAnswer = 'start' | 'ask' | 'later' | 'error';

async function checkedVerdict(deps: ReadyCandidateDeps, ticket: WorkbenchTicket, round: CheckRound, usageAllows: () => Promise<boolean>): Promise<RuleAnswer> {
  const recorded = recordedVerdict(deps.db, ticket);
  if (recorded !== undefined) return recorded === 'ordinary' ? 'start' : 'ask';
  if (deps.selfStartCheck === undefined || checkFailedRecently(deps.db, ticket, deps.now())) return 'ask';
  if (round.failed || round.left === 0 || !(await usageAllows())) return 'later';
  round.left -= 1;
  const verdict = await deps.selfStartCheck(ticket);
  round.failed = verdict === 'failed';
  return verdict === 'ordinary' ? 'start' : 'ask';
}

async function answerOfRule(deps: ReadyCandidateDeps, ticket: WorkbenchTicket, round: CheckRound, usageAllows: () => Promise<boolean>): Promise<RuleAnswer> {
  try {
    if (!ruleCovers(deps.db, ticket)) return 'ask';
    const answer = await checkedVerdict(deps, ticket, round, usageAllows);
    return answer === 'start' && (await deps.ticketStarts.deniedAtKeg(ticket.id)) ? 'ask' : answer;
  } catch (error) {
    console.error(`bullpen: the start check of ${ticket.id} failed (${error instanceof Error ? error.name : 'unknown error'}); it asks Kevin`);
    return 'error';
  }
}

function startUnapprovedReason(deps: ReadyCandidateDeps, ticket: WorkbenchTicket, status: StartStatus, ruled: RuleAnswer): string {
  if (ruled === 'error') return `${START_UNAPPROVED_REASON}. Held by: ${CHECK_FAILED_HOLD}`;
  return `${START_UNAPPROVED_REASON}. ${startHeldBy(deps.db, ticket, status, deps.now(), 'Keg shows a denied request for it, or could not be read')}`;
}

function pacerReason(decision: PacerDecision): string {
  return decision.allow ? '' : decision.reason;
}

async function admitWithFailover(deps: ReadyCandidateDeps, priority: number): Promise<PacerDecision> {
  const decision = await deps.pacer.admit({ priority, activeRuns: localRuns(deps.supervisor.activeRuns()).length, staleSlack: true });
  if (decision.allow || !isSubscriptionUsageRefusal(decision.reason)) return decision;
  return (await deps.supervisor.apiCreditReady(priority)) ? { allow: true, band: decision.band } : decision;
}

type CandidateBase = Pick<ReadyCandidate, 'project' | 'ticket' | 'title' | 'priority' | 'score' | 'version' | 'held'>;
type CutoverOnce = () => Promise<AuthCutover>;
type AdmitOnce = (priority: number) => Promise<PacerDecision>;

function refused(base: CandidateBase, directiveId: number | undefined, reason: string): ReadyCandidate {
  return { ...base, directiveId, verdict: 'refused', reason };
}

async function blockForStoppingLabel(deps: ReadyCandidateDeps, ticket: WorkbenchTicket, reason: string): Promise<void> {
  const label = stoppingLabel(ticket);
  if (label === undefined || ticket.claimActive || protectedUnblockRefusal(ticket, deps.projects) !== undefined) return;
  await writeStoppingBlock(deps, ticket, label, stoppingBlocker(label, reason));
}

async function refusalBeforeDirective(
  deps: ReadyCandidateDeps, project: ProjectConfig, ticket: WorkbenchTicket, openSubtickets: readonly string[], cutoverOnce: CutoverOnce,
): Promise<string | undefined> {
  const labelRefusal = refuseLabelledTicket(ticket);
  if (labelRefusal !== undefined) {
    if (deps.writeBlocks === true) await blockForStoppingLabel(deps, ticket, labelRefusal);
    return labelRefusal;
  }
  const humanRefusal = refuseSupervisedStart(project, ticket) ?? refuseHeldProject(ticket, project);
  if (humanRefusal !== undefined) return humanRefusal;
  return (await policyRefusal(deps, project.name, ticket, openSubtickets, cutoverOnce, isReviewerFiled(deps.db, ticket)))
    ?? capabilityRefusal(preflightTicket(ticket, project, deps.projects, isProtectedProject(project)));
}

type PolicyDeps = Pick<ReadyCandidateDeps, 'db' | 'projects' | 'selfTrustedCreators' | 'now'>;

async function policyRefusal(
  deps: PolicyDeps, projectName: string, ticket: WorkbenchTicket, openSubtickets: readonly string[], cutoverOnce: CutoverOnce,
  reviewerFiled: boolean,
): Promise<string | undefined> {
  const selfRefusal = refuseUntrustedSelfTicket(ticket, projectName, deps.projects, deps.selfTrustedCreators, await cutoverOnce(), reviewerFiled);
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
  const heldProject = refuseHeldProject(ticket, deps.projects.find((candidate) => candidate.workbenchProject === ticket.projectId));
  if (heldProject !== undefined) return heldProject;
  const inactive = (await deps.workbench.listProjects()).some((project) => project.id === ticket.projectId && project.status !== 'active');
  if (inactive) return `Workbench project ${ticket.projectId} is paused or archived`;
  const subtickets = (await openSubticketsOf(deps.workbench, ticket.projectId, [ticket])).get(ticket.id.toUpperCase()) ?? [];
  const reviewerMayStart = isReviewerFiled(deps.db, ticket) && ruleAllowsClaim(deps.db, ticket);
  const refusal = await policyRefusal(deps, ticket.projectId, ticket, subtickets, deps.authCutover, reviewerMayStart);
  if (refusal !== undefined) return refusal;
  const directive = resolveDispatchDirective(deps.db, ticket, undefined);
  if (!directive.ok) return directive.reason;
  if (getDirective(deps.db, directive.directiveId)?.active !== true) return INACTIVE_DIRECTIVE_REASON;
  return isAutoDispatchCapped(deps.db, ticket.id, deps.now(), ticket.version) ? AUTO_CAP_REASON : undefined;
}

async function informingWriteRule(deps: Pick<ReadyCandidateDeps, 'selfTrustedCreators' | 'authCutover'>): Promise<(entry: TicketInformation) => boolean> {
  const trusted = [...SELF_TRUSTED_CREATORS, ...deps.selfTrustedCreators].filter((actor) => !actor.startsWith('bullpen'));
  const cutover = await deps.authCutover();
  return (entry) => trusted.includes(entry.actor)
    && creatorNameBelievable({ createdByAuthenticated: entry.authenticated, createdAt: entry.createdAt }, cutover);
}

async function candidateFor(
  deps: ReadyCandidateDeps,
  project: ProjectConfig,
  ticket: WorkbenchTicket,
  busy: Set<string>,
  openSubtickets: readonly string[],
  cutoverOnce: CutoverOnce,
  admitOnce: AdmitOnce,
  round: CheckRound,
): Promise<ReadyCandidate> {
  const base = { project: project.name, ticket: ticket.id, title: ticket.title, priority: ticket.priority, version: ticket.version, ...(ticket.score === undefined ? {} : { score: ticket.score }), ...(ticket.dispatchHold === undefined ? {} : { held: true as const }) };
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
  const realStatus = needsStartApproval(project, ticket) ? await deps.ticketStarts.status(ticket) : undefined;
  const beckwithAdmits = async (): Promise<boolean> => deps.supervisor.beckwithTargetFor?.(project, ticket.workType) !== undefined
    && (await deps.pacer.admit({ priority: ticket.priority, activeRuns: localRuns(deps.supervisor.activeRuns()).length, staleSlack: true, skipConcurrency: true })).allow;
  const ruled = selfStartProjectOf(ticket) !== undefined && (realStatus === 'unasked' || realStatus === 'auto_approved' || realStatus === 'waiting')
    ? await answerOfRule(deps, ticket, round, async () => (await beckwithAdmits()) || (await admitOnce(ticket.priority)).allow) : 'ask';
  if (ruled === 'later') return refused(base, directive.directiveId, START_UNCHECKED_REASON);
  const start = realStatus === undefined ? undefined : {
    fingerprint: ticketFingerprint(ticket), status: ruled === 'start' ? 'approved' as const : realStatus,
    ...(trusted ? { trusted: true as const } : {}), ...(ruled === 'start' ? { selfStart: true as const } : {}),
    ...(isReviewerFiled(deps.db, ticket) ? { reviewerFiled: true as const } : {}),
  };
  const changed = (await changedSinceUndoneRun({ ...deps, informingWriteRule: () => informingWriteRule(deps) }, ticket.id)) ? { changedSinceRun: true as const } : {};
  const passed = { ...base, ...changed, directiveId: directive.directiveId, ...(start === undefined ? {} : { start }) };
  if (start !== undefined && start.status !== 'approved') return { ...passed, verdict: 'refused', reason: startUnapprovedReason(deps, ticket, start.status, ruled) };
  if (await beckwithAdmits()) return { ...passed, verdict: 'admissible', onBeckwith: true };
  const decision = await admitOnce(ticket.priority);
  return decision.allow ? { ...passed, verdict: 'admissible' } : { ...passed, verdict: 'refused', reason: pacerReason(decision) };
}

export const REPO_BUSY_REASON = 'repo_busy';

export async function readyP0Tickets(workbench: Pick<WorkbenchClient, 'listReady'>, project: ProjectConfig): Promise<string[]> {
  return (await workbench.listReady(project.workbenchProject)).filter((ticket) => ticket.dispatchHold === undefined && dispatchPriorityOf(project, ticket.priority) === 0).map((ticket) => ticket.id);
}

export async function readyCandidates(deps: ReadyCandidateDeps, only?: string[], onSkipped: (project: ProjectConfig, reason: string) => void = () => undefined): Promise<ReadyCandidate[]> {
  const active = deps.supervisor.activeRuns();
  const running = localRuns(active).map((run) => run.project);
  const busy = new Set(active.map((run) => run.project));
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
  const round: CheckRound = { left: MAX_START_CHECKS, failed: false };
  const isFull = (project: ProjectConfig): boolean => repoFull(project.name, running, runCeiling);
  const fitsBeckwith = (project: ProjectConfig, workType: string | undefined): boolean => deps.supervisor.beckwithTargetFor?.(project, workType) !== undefined;
  const mayFitBeckwith = (project: ProjectConfig): boolean => fitsBeckwith(project, 'research') || fitsBeckwith(project, 'planned');
  const skipReason = async (project: ProjectConfig): Promise<string | undefined> => {
    if (isFull(project) && !mayFitBeckwith(project)) return REPO_BUSY_REASON;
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
    const listed = (await deps.workbench.listReady(project.workbenchProject)).map((ticket) => withDispatchPriority(project, ticket)).sort(byPriorityThenScore);
    const tickets = isFull(project) ? listed.filter((ticket) => fitsBeckwith(project, ticket.workType)) : listed;
    if (isFull(project) && tickets.length === 0) onSkipped(project, REPO_BUSY_REASON);
    const children = await openSubticketsOf(deps.workbench, project.workbenchProject, tickets);
    for (const ticket of tickets) candidates.push(await candidateFor(deps, project, ticket, busy, children.get(ticket.id.toUpperCase()) ?? [], cutoverOnce, admitOnce, round));
  }
  return candidates.sort(byPriorityThenScore);
}
