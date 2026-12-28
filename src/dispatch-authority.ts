import { hasWorkbenchHoldLabel } from './ask-first-labels.js';
import { hasHumanHold, isTrustedCreatorStart, TRUSTED_START_CREATORS } from './trusted-start.js';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient, WorkbenchTicket } from './clients/workbench.js';
import type { ProjectConfig } from './config.js';
import { creatorNameBelievable } from './creator-auth.js';
import type { AuthCutover } from './creator-auth.js';
import { getTicketDirective } from './directives.js';
import { reroutedTo } from './reroute/label.js';
import { RELEASE_STOP_OUTCOME } from './run-outcomes.js';
import { ownVersion } from './store/ticket-versions.js';
import { fenceUntrusted } from './untrusted.js';

export const READY_QUEUE_DIRECTIVE_ID = 0;
const READY_STATUS = 'ready';

export const AUTO_DISPATCH_CAP = 3;
const AUTO_DISPATCH_WINDOW_MS = 24 * 60 * 60 * 1000;

export const NO_DIRECTIVE_REASON = 'no_directive';
export const AUTO_CAP_REASON = `autonomous dispatch cap reached (${AUTO_DISPATCH_CAP} per ticket per 24h); Kevin must dispatch it or say so`;

export const SELF_PROJECT = 'bullpen';
export const SELF_TRUSTED_CREATORS: readonly string[] = ['human', 'claude-mac', 'bullpen-audit'];
export const SELF_UNTRUSTED_REASON = 'self-improvement tickets need a ticket created by Kevin or the self-audit';
export const SELF_UNAUTHENTICATED_REASON = 'self-improvement tickets created after Workbench\'s auth cutover need a creator Workbench authenticated';

export const PROTECTED_PROJECTS: readonly string[] = [SELF_PROJECT, 'workbench', 'kegclaude', 'infra'];
export const PROTECTED_WORKBENCH_PROJECTS: readonly string[] = [SELF_PROJECT, 'bench', 'agentconfig', 'infra'];

export function protectedUntrustedReason(name: string): string {
  return `tickets in protected project ${name} need a ticket created by Kevin or the self-audit`;
}
export function protectedUnauthenticatedReason(name: string): string {
  return `tickets in protected project ${name} created after Workbench's auth cutover need a creator Workbench authenticated`;
}

export function isWorkbenchProject(project: Pick<ProjectConfig, 'name' | 'workbenchProject'>): boolean {
  return project.name === 'workbench' || project.workbenchProject === 'bench';
}

export function isProtectedProject(project: Pick<ProjectConfig, 'name' | 'workbenchProject'>): boolean {
  return PROTECTED_PROJECTS.includes(project.name) || PROTECTED_WORKBENCH_PROJECTS.includes(project.workbenchProject);
}

function startsWithoutTap(project: Pick<ProjectConfig, 'sideBranch'>, ticket: WorkbenchTicket): boolean {
  return project.sideBranch === true && ticket.externalSource !== true && isTrustedCreatorStart(ticket)
    && ticket.textEditedByAuthenticated === true && TRUSTED_START_CREATORS.includes(ticket.textEditedBy ?? '');
}

export function needsStartApproval(project: Pick<ProjectConfig, 'name' | 'workbenchProject' | 'sideBranch'>, ticket: WorkbenchTicket): boolean {
  return isProtectedProject(project) && !startsWithoutTap(project, ticket);
}

export function protectedProjectOfTicket(ticket: Pick<WorkbenchTicket, 'projectId'>, projects: readonly ProjectConfig[]): string | undefined {
  const managed = projects.find((project) => project.workbenchProject === ticket.projectId);
  if (managed !== undefined && isProtectedProject(managed)) return managed.name;
  return PROTECTED_WORKBENCH_PROJECTS.includes(ticket.projectId) ? ticket.projectId : undefined;
}

export function protectedUnblockRefusal(ticket: WorkbenchTicket, projects: readonly ProjectConfig[]): string | undefined {
  const name = protectedProjectOfTicket(ticket, projects);
  if (name === undefined || isSelfTicket(ticket, projects)) return undefined;
  return `tickets in protected project ${name} can only be edited by Kevin or the self-audit`;
}

export function isProtectedTicket(ticket: Pick<WorkbenchTicket, 'projectId'>, projects: readonly ProjectConfig[]): boolean {
  return protectedProjectOfTicket(ticket, projects) !== undefined;
}

export type DirectiveResolution = { ok: true; directiveId: number } | { ok: false; reason: string };

function pickDirective(db: DatabaseSync, ticket: WorkbenchTicket, explicit: number | undefined): number | undefined {
  if (explicit !== undefined) return explicit;
  const linked = getTicketDirective(db, ticket.id);
  if (linked !== undefined) return linked;
  return ticket.status === READY_STATUS ? READY_QUEUE_DIRECTIVE_ID : undefined;
}

function refuseDirectiveZero(db: DatabaseSync, ticket: WorkbenchTicket, explicit: number | undefined, resolved: number | undefined): string | undefined {
  if (resolved !== READY_QUEUE_DIRECTIVE_ID) return undefined;
  if (ticket.status !== READY_STATUS) return `directive #0 covers only Ready tickets (ticket is ${fenceUntrusted('workbench', ticket.status)})`;
  if (explicit !== READY_QUEUE_DIRECTIVE_ID) return undefined;
  const linked = getTicketDirective(db, ticket.id);
  if (linked !== undefined && linked !== READY_QUEUE_DIRECTIVE_ID) return `ticket is linked to directive ${linked}; dispatch it under that directive`;
  return undefined;
}

export function resolveDispatchDirective(db: DatabaseSync, ticket: WorkbenchTicket, explicit: number | undefined): DirectiveResolution {
  const directiveId = pickDirective(db, ticket, explicit);
  const refusal = refuseDirectiveZero(db, ticket, explicit, directiveId);
  if (refusal !== undefined) return { ok: false, reason: refusal };
  if (directiveId === undefined) return { ok: false, reason: NO_DIRECTIVE_REASON };
  return { ok: true, directiveId };
}

export const CLAIM_UNREACHABLE_OUTCOME = 'claim_unreachable';

export const UNSTARTED_RUN_OUTCOMES = ['claim_failed', CLAIM_UNREACHABLE_OUTCOME, 'setup_failed'] as const;

const UNCOUNTED_RUN_OUTCOMES: readonly string[] = [...UNSTARTED_RUN_OUTCOMES, RELEASE_STOP_OUTCOME];

export function isAutoDispatchCapped(db: DatabaseSync, ticket: string, now: Date, version: number | undefined): boolean {
  const ownLast = ownVersion(db, ticket);
  if (version !== undefined && ownLast !== undefined && version > ownLast) return false;
  const since = new Date(now.getTime() - AUTO_DISPATCH_WINDOW_MS).toISOString();
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM events d LEFT JOIN runs r ON r.id = json_extract(d.payload, '$.runId')
      WHERE d.kind = 'dispatch' AND d.ticket = ? AND d.ts >= ? AND json_extract(d.payload, '$.auto') = 1
        AND COALESCE(r.outcome, '') NOT IN (${UNCOUNTED_RUN_OUTCOMES.map(() => '?').join(', ')})
        AND d.id >= (SELECT COALESCE(MAX(id), 0) FROM events WHERE kind = 'dispatch' AND ticket = ? AND ts >= ?
          AND json_extract(payload, '$.reset') = 1)`)
    .get(ticket, since, ...UNCOUNTED_RUN_OUTCOMES, ticket, since);
  return Number(row?.['n'] ?? 0) >= AUTO_DISPATCH_CAP;
}

export function isSelfTicket(ticket: WorkbenchTicket, projects: readonly ProjectConfig[]): boolean {
  if (ticket.projectId === SELF_PROJECT) return true;
  return projects.some((project) => project.workbenchProject === ticket.projectId && project.name === SELF_PROJECT);
}

export function refuseUntrustedSelfTicket(
  ticket: WorkbenchTicket,
  projectName: string,
  projects: readonly ProjectConfig[],
  extraTrustedCreators: readonly string[],
  cutover: AuthCutover,
  reviewerFiled = false,
): string | undefined {
  if (reviewerFiled) return undefined;
  const self = isSelfTicket(ticket, projects) || projectName === SELF_PROJECT;
  const protectedName = self ? SELF_PROJECT : (protectedProjectOfTicket(ticket, projects) ?? (PROTECTED_PROJECTS.includes(projectName) ? projectName : undefined));
  if (protectedName === undefined) return undefined;
  if (!SELF_TRUSTED_CREATORS.includes(ticket.createdBy) && !extraTrustedCreators.includes(ticket.createdBy)) {
    return self ? SELF_UNTRUSTED_REASON : protectedUntrustedReason(protectedName);
  }
  if (creatorNameBelievable(ticket, cutover)) return undefined;
  return self ? SELF_UNAUTHENTICATED_REASON : protectedUnauthenticatedReason(protectedName);
}

export const UNMET_DEPENDENCIES_REASON = 'waiting_on_dependencies';

export function refuseUnmetDependencies(ticket: WorkbenchTicket, inferred: ReadonlySet<string> = new Set()): string | undefined {
  const waitingOn = (ticket.blockedBy ?? []).map((id) => (inferred.has(id) ? `${id} (inferred)` : id));
  if (waitingOn.length > 0) return `${UNMET_DEPENDENCIES_REASON}: ${waitingOn.join(', ')}`;
  return undefined;
}

export const OPEN_SUBTICKETS_REASON = 'waiting_on_subtickets';
export const CLAIMED_ELSEWHERE_REASON = 'claimed_by_another_agent';
export const CLAIM_FAILED_UNCHANGED_REASON = 'claim_failed_unchanged';
export const CLAIM_FAILED_RETRY_MS = 6 * 60 * 60 * 1000;
export const UNCLAIMABLE_REASONS: readonly string[] = [UNMET_DEPENDENCIES_REASON, OPEN_SUBTICKETS_REASON, CLAIMED_ELSEWHERE_REASON, CLAIM_FAILED_UNCHANGED_REASON];

export function refuseDispatchHold(ticket: Pick<WorkbenchTicket, 'dispatchHold'>): string | undefined {
  return ticket.dispatchHold === undefined ? undefined : fenceUntrusted('workbench', ticket.dispatchHold);
}

export function refuseUnclaimableTicket(ticket: WorkbenchTicket, openSubtickets: readonly string[], inferred?: ReadonlySet<string>): string | undefined {
  const hold = refuseDispatchHold(ticket);
  if (hold !== undefined) return hold;
  const dependencyRefusal = refuseUnmetDependencies(ticket, inferred);
  if (dependencyRefusal !== undefined) return dependencyRefusal;
  if (openSubtickets.length > 0) return `${OPEN_SUBTICKETS_REASON}: ${openSubtickets.join(', ')}`;
  return ticket.claimActive === true ? CLAIMED_ELSEWHERE_REASON : undefined;
}

const FINISHED_STATUSES: readonly string[] = ['done', 'cancelled'];

export async function openSubticketsOf(workbench: Pick<WorkbenchClient, 'listTasks'>, workbenchProject: string, known: WorkbenchTicket[]): Promise<Map<string, string[]>> {
  if (known.length === 0) return new Map();
  let open: WorkbenchTicket[] = known;
  try {
    open = await workbench.listTasks(workbenchProject, 'active');
  } catch {}
  const parentOf = new Map(open.map((task) => [task.id.toUpperCase(), task.parentId]));
  const children = new Map<string, string[]>();
  for (const task of open) {
    if (FINISHED_STATUSES.includes(task.status)) continue;
    const id = task.id.toUpperCase();
    const seen = new Set([id]);
    for (let ancestor = task.parentId; ancestor !== undefined && !seen.has(ancestor); ancestor = parentOf.get(ancestor)) {
      seen.add(ancestor);
      children.set(ancestor, [...(children.get(ancestor) ?? []), id]);
    }
  }
  return children;
}

export function refuseRepeatClaimFailure(db: DatabaseSync, ticket: Pick<WorkbenchTicket, 'id' | 'version'>, now: Date): string | undefined {
  const row = db
    .prepare(`SELECT d.ts AS ts, json_extract(d.payload, '$.version') AS version, r.outcome AS outcome
      FROM events d LEFT JOIN runs r ON r.id = json_extract(d.payload, '$.runId')
      WHERE d.kind = 'dispatch' AND d.ticket = ? ORDER BY d.id DESC LIMIT 1`)
    .get(ticket.id);
  if (row === undefined || row['outcome'] !== 'claim_failed') return undefined;
  if (Date.parse(String(row['ts'])) < now.getTime() - CLAIM_FAILED_RETRY_MS) return undefined;
  const versions = [row['version'], ownVersion(db, ticket.id)].filter((value): value is number => typeof value === 'number');
  if (versions.length === 0 || ticket.version > Math.max(...versions)) return undefined;
  return `${CLAIM_FAILED_UNCHANGED_REASON}: Workbench refused the last claim and the ticket has not changed since (version ${ticket.version})`;
}

export const HUMAN_ONLY_LABELS: readonly string[] = ['human-step', 'human-only'];
export const HUMAN_ONLY_REASON = 'ticket is labelled human-step or human-only: it needs Kevin\'s hands; Leon may comment or draft steps, but Bullpen never claims or dispatches it';

export const NO_BULLPEN_LABEL = 'no-bullpen';
export const NO_BULLPEN_REASON = 'ticket is labelled no-bullpen: Bullpen never claims or dispatches it until the label is removed';

export function hasNoBullpenLabel(ticket: Pick<WorkbenchTicket, 'labels'>): boolean {
  return (ticket.labels ?? []).some((label) => label.trim().toLowerCase() === NO_BULLPEN_LABEL);
}

export function isHumanOnlyTicket(ticket: Pick<WorkbenchTicket, 'labels'>): boolean {
  return (ticket.labels ?? []).some((label) => HUMAN_ONLY_LABELS.includes(label.trim().toLowerCase()));
}

export function refuseHumanOnlyTicket(ticket: Pick<WorkbenchTicket, 'labels'>): string | undefined {
  if (isHumanOnlyTicket(ticket)) return HUMAN_ONLY_REASON;
  if (hasNoBullpenLabel(ticket)) return NO_BULLPEN_REASON;
  const agent = reroutedTo(ticket.labels);
  return agent === undefined ? undefined : `ticket is handed off to another agent (label handoff:${agent}): Bullpen starts it again only once the label is removed`;
}

export const WORKBENCH_HOLD_REASON = 'ticket is labelled hold or on-hold in Workbench: no start, retry or approval takes it until the label is removed';

export function refuseWorkbenchHold(ticket: Pick<WorkbenchTicket, 'labels'>): string | undefined {
  return hasWorkbenchHoldLabel(ticket.labels) ? WORKBENCH_HOLD_REASON : undefined;
}

export function refuseLabelledTicket(ticket: Pick<WorkbenchTicket, 'labels'>): string | undefined {
  return refuseHumanOnlyTicket(ticket) ?? refuseWorkbenchHold(ticket);
}

export function stoppingLabel(ticket: Pick<WorkbenchTicket, 'labels'>): string | undefined {
  return (ticket.labels ?? []).find((label) => {
    const normal = label.trim().toLowerCase();
    return HUMAN_ONLY_LABELS.includes(normal) || hasWorkbenchHoldLabel([normal]);
  });
}

export function stoppingBlocker(label: string, reason: string): Record<string, unknown> {
  return {
    cause: 'custom',
    reason,
    resolution: {
      owner: 'agent',
      action: `Bullpen starts this ticket again once the ${label} label is removed`,
      condition: { kind: 'hold_cleared', label },
    },
  };
}

export function refuseSupervisedStart(project: ProjectConfig, ticket: WorkbenchTicket): string | undefined {
  return isWorkbenchProject(project) && hasHumanHold(ticket) ? 'Workbench ticket has a human-held label' : undefined;
}

export function isBarredFromRedeploy(project: ProjectConfig, ticket: WorkbenchTicket, projects: readonly ProjectConfig[]): boolean {
  return isProtectedProject(project) || protectedProjectOfTicket(ticket, projects) !== undefined || refuseLabelledTicket(ticket) !== undefined;
}

export const HELD_WORKBENCH_PROJECTS: readonly string[] = ['openvball'];
export const HELD_REPOSITORIES: readonly string[] = ['open-volleyball-analysis'];
export const HELD_PROJECT_REASON = 'open-volleyball-analysis is reserved for its own agents: Bullpen starts nothing in it';

function repositoryNameOf(repo: string): string {
  return repo.trim().replace(/\/+$/, '').replace(/\.git$/i, '').split(/[/:]/).at(-1)?.toLowerCase() ?? '';
}

export function refuseHeldProject(ticket: Pick<WorkbenchTicket, 'projectId'>, project: Pick<ProjectConfig, 'workbenchProject' | 'repo'> | undefined): string | undefined {
  const ids = [ticket.projectId, project?.workbenchProject ?? ''];
  const held = ids.some((id) => HELD_WORKBENCH_PROJECTS.includes(id)) || (project !== undefined && HELD_REPOSITORIES.includes(repositoryNameOf(project.repo)));
  return held ? HELD_PROJECT_REASON : undefined;
}
