import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { dispatchPriorityOf } from '../config.js';
import type { ProjectConfig } from '../config.js';
import { githubAuthPaused } from '../coordinator/credential-pause.js';
import type { Supervisor } from '../coordinator/supervisor.js';
import type { AuthCutover } from '../creator-auth.js';
import { getDirective } from '../directives.js';
import { AUTO_CAP_REASON, isAutoDispatchCapped, isProtectedProject, refuseHumanOnlyTicket, refuseUnmetDependencies, refuseUntrustedSelfTicket, resolveDispatchDirective } from '../dispatch-authority.js';
import { refuseEditedPrototypeTicket } from '../prototypes/approval.js';
import { refusePrototypeStart } from '../prototypes/budget.js';
import { refuseHeldTicket } from '../holds.js';
import type { HasKegToken } from '../keg-token-presence.js';
import { START_UNAPPROVED_REASON } from '../ticket-starts.js';
import type { StartStatus, TicketStartGate } from '../ticket-starts.js';
import { refuseUnapprovedExternalTicket, ticketFingerprint } from '../triage/approval.js';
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
  start?: { fingerprint: string; status: StartStatus };
}

export interface ReadyCandidateDeps {
  db: DatabaseSync;
  projects: ProjectConfig[];
  workbench: WorkbenchClient;
  supervisor: Pick<Supervisor, 'activeRuns'>;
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
    const decision = await deps.pacer.admit({ priority, activeRuns: deps.supervisor.activeRuns().length });
    verdicts.set(priority, decision);
    return decision;
  };

  let cutover: AuthCutover | undefined;
  const cutoverOnce = async (): Promise<AuthCutover> => (cutover ??= await deps.authCutover());

  // BULLPEN-133: GitHub rejected Bullpen's token a moment ago; every start would fail the same way, so none is tried.
  if (githubAuthPaused(deps.db, deps.now())) return [];
  const inactive = await inactiveWorkbenchProjects(deps.workbench);
  const candidates: ReadyCandidate[] = [];
  for (const project of deps.projects) {
    if (only !== undefined && !only.includes(project.name)) continue;
    if (busy.has(project.name)) continue;
    // BULLPEN-131: a paused or archived Workbench project is left alone, as Workbench's own queue does.
    if (inactive.has(project.workbenchProject)) continue;
    // Before Workbench and the pacer: a run for this project would fail at setup and block the ticket.
    if (project.deploy.kind === 'keg' && !(await deps.hasKegToken(project.deploy.kegService))) continue;
    const tickets = (await deps.workbench.listReady(project.workbenchProject)).map((ticket) => withDispatchPriority(project, ticket)).sort(byPriority);
    for (const ticket of tickets) {
      const base = { project: project.name, ticket: ticket.id, title: ticket.title, priority: ticket.priority, version: ticket.version };
      const humanRefusal = refuseHumanOnlyTicket(ticket);
      if (humanRefusal !== undefined) {
        candidates.push({ ...base, directiveId: undefined, verdict: 'refused', reason: humanRefusal });
        continue;
      }
      const selfRefusal = refuseUntrustedSelfTicket(ticket, project.name, deps.projects, deps.selfTrustedCreators, await cutoverOnce());
      if (selfRefusal !== undefined) {
        candidates.push({ ...base, directiveId: undefined, verdict: 'refused', reason: selfRefusal });
        continue;
      }
      const externalRefusal = refuseUnapprovedExternalTicket(deps.db, ticket, await cutoverOnce(), deps.selfTrustedCreators);
      if (externalRefusal !== undefined) {
        candidates.push({ ...base, directiveId: undefined, verdict: 'refused', reason: externalRefusal });
        continue;
      }
      const dependencyRefusal = refuseUnmetDependencies(ticket);
      if (dependencyRefusal !== undefined) {
        candidates.push({ ...base, directiveId: undefined, verdict: 'refused', reason: dependencyRefusal });
        continue;
      }
      const holdRefusal = refuseHeldTicket(deps.db, ticket.id, deps.now());
      if (holdRefusal !== undefined) {
        candidates.push({ ...base, directiveId: undefined, verdict: 'refused', reason: holdRefusal });
        continue;
      }
      const directive = resolveDispatchDirective(deps.db, ticket, undefined);
      if (!directive.ok) {
        candidates.push({ ...base, directiveId: undefined, verdict: 'refused', reason: directive.reason });
        continue;
      }
      // The same check the dispatch guard makes, so a revoked #0 or revoked standing rule is never offered.
      if (getDirective(deps.db, directive.directiveId)?.active !== true) {
        candidates.push({ ...base, directiveId: directive.directiveId, verdict: 'refused', reason: INACTIVE_DIRECTIVE_REASON });
        continue;
      }
      if (isAutoDispatchCapped(deps.db, ticket.id, deps.now(), ticket.version)) {
        candidates.push({ ...base, directiveId: directive.directiveId, verdict: 'capped', reason: AUTO_CAP_REASON });
        continue;
      }
      const prototypeRefusal = refuseEditedPrototypeTicket(deps.db, ticket) ?? refusePrototypeStart(deps.db, project, ticket.id, [...busy], deps.projects);
      if (prototypeRefusal !== undefined) {
        candidates.push({ ...base, directiveId: directive.directiveId, verdict: 'refused', reason: prototypeRefusal });
        continue;
      }
      const start = isProtectedProject(project) ? { fingerprint: ticketFingerprint(ticket), status: await deps.ticketStarts.status(ticket) } : undefined;
      const passed = { ...base, directiveId: directive.directiveId, ...(start === undefined ? {} : { start }) };
      if (start !== undefined && start.status !== 'approved') {
        candidates.push({ ...passed, verdict: 'refused', reason: START_UNAPPROVED_REASON });
        continue;
      }
      const decision = await admitOnce(ticket.priority);
      if (decision.allow) candidates.push({ ...passed, verdict: 'admissible' });
      else candidates.push({ ...passed, verdict: 'refused', reason: pacerReason(decision) });
    }
  }
  return candidates.sort((a, b) => a.priority - b.priority);
}
