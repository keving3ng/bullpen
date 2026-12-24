import { hasWorkbenchHoldLabel } from './ask-first-labels.js';
import { hasHumanHold } from './trusted-start.js';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient, WorkbenchTicket } from './clients/workbench.js';
import type { ProjectConfig } from './config.js';
import { creatorNameBelievable } from './creator-auth.js';
import type { AuthCutover } from './creator-auth.js';
import { getTicketDirective } from './directives.js';
import { RELEASE_STOP_OUTCOME } from './run-outcomes.js';
import { ownVersion } from './store/ticket-versions.js';
import { fenceUntrusted } from './untrusted.js';

/** Spec §5.3: directive #0 is "Work the Ready queue", so a Ready ticket is covered by it. */
export const READY_QUEUE_DIRECTIVE_ID = 0;
const READY_STATUS = 'ready';

/** Auto-dispatch cap: 3 autonomous dispatches per ticket per 24 h; a 4th is reported as stuck. */
export const AUTO_DISPATCH_CAP = 3;
const AUTO_DISPATCH_WINDOW_MS = 24 * 60 * 60 * 1000;

export const NO_DIRECTIVE_REASON = 'no_directive';
export const AUTO_CAP_REASON = `autonomous dispatch cap reached (${AUTO_DISPATCH_CAP} per ticket per 24h); Kevin must dispatch it or say so`;

/** The Workbench project id (and Bullpen project name) of Bullpen itself. */
export const SELF_PROJECT = 'bullpen';
/** Workbench creators trusted to file Bullpen self-improvement tickets; matches Keg's self_deploy.trusted_creators default. */
export const SELF_TRUSTED_CREATORS: readonly string[] = ['human', 'claude-mac', 'bullpen-audit'];
export const SELF_UNTRUSTED_REASON = 'self-improvement tickets need a ticket created by Kevin or the self-audit';
export const SELF_UNAUTHENTICATED_REASON = 'self-improvement tickets created after Workbench\'s auth cutover need a creator Workbench authenticated';

/**
 * Managed projects whose changes reach Bullpen's own authority or Kevin's agents (BULLPEN-58), by Bullpen project name:
 * - bullpen deploys itself;
 * - workbench is Bullpen's authorization source (tickets, creators, claims, the Ready queue);
 * - kegclaude is Markdown that Kevin's agents load as instructions (root CLAUDE.md/AGENTS.md link to it);
 * - infra (jonas-config, BULLPEN-375) is the shared server and deployment configuration, Keg included.
 * Their tickets get the self-ticket trust rule, Leon may not edit them, and they start only
 * once Kevin approved the start in keg-stamper or asked for it in Telegram (src/ticket-starts.ts, BULLPEN-74).
 */
export const PROTECTED_PROJECTS: readonly string[] = [SELF_PROJECT, 'workbench', 'kegclaude', 'infra'];
/** The Workbench ids of PROTECTED_PROJECTS, so the gate holds even if an entry is renamed or missing from projects.json. */
export const PROTECTED_WORKBENCH_PROJECTS: readonly string[] = [SELF_PROJECT, 'bench', 'agentconfig', 'infra'];

/** The protected-project reasons for a project other than Bullpen itself. */
export function protectedUntrustedReason(name: string): string {
  return `tickets in protected project ${name} need a ticket created by Kevin or the self-audit`;
}
export function protectedUnauthenticatedReason(name: string): string {
  return `tickets in protected project ${name} created after Workbench's auth cutover need a creator Workbench authenticated`;
}

/** Workbench gets a separate release handoff even if its Bullpen entry is renamed. */
export function isWorkbenchProject(project: Pick<ProjectConfig, 'name' | 'workbenchProject'>): boolean {
  return project.name === 'workbench' || project.workbenchProject === 'bench';
}

/** True for a project in PROTECTED_PROJECTS, by Bullpen name or Workbench id. */
export function isProtectedProject(project: Pick<ProjectConfig, 'name' | 'workbenchProject'>): boolean {
  return PROTECTED_PROJECTS.includes(project.name) || PROTECTED_WORKBENCH_PROJECTS.includes(project.workbenchProject);
}

/**
 * The protected project a ticket belongs to (its Bullpen name, or its Workbench id when no managed project
 * carries it), or undefined. Keyed on the ticket's Workbench project, so it holds whichever name the dispatch path sees.
 */
export function protectedProjectOfTicket(ticket: Pick<WorkbenchTicket, 'projectId'>, projects: readonly ProjectConfig[]): string | undefined {
  const managed = projects.find((project) => project.workbenchProject === ticket.projectId);
  if (managed !== undefined && isProtectedProject(managed)) return managed.name;
  return PROTECTED_WORKBENCH_PROJECTS.includes(ticket.projectId) ? ticket.projectId : undefined;
}

/**
 * BULLPEN-66: refusal for clearing a blocker in code (Kevin's answer, the dependency sweep) on a ticket of a protected
 * project whose tickets Leon cannot edit (Workbench, kegclaude), or undefined. Bullpen's own tickets are the exception
 * the ticket names (BULLPEN-62, and BULLPEN-63 and BULLPEN-39 waiting on it); their spec is never rewritten (see
 * mayFoldIntoSpec), only status and blocker change, and they start only with Kevin's approval.
 */
export function protectedUnblockRefusal(ticket: WorkbenchTicket, projects: readonly ProjectConfig[]): string | undefined {
  const name = protectedProjectOfTicket(ticket, projects);
  if (name === undefined || isSelfTicket(ticket, projects)) return undefined;
  return `tickets in protected project ${name} can only be edited by Kevin or the self-audit`;
}

/** True for a ticket of a protected project (see PROTECTED_PROJECTS). */
export function isProtectedTicket(ticket: Pick<WorkbenchTicket, 'projectId'>, projects: readonly ProjectConfig[]): boolean {
  return protectedProjectOfTicket(ticket, projects) !== undefined;
}

export type DirectiveResolution = { ok: true; directiveId: number } | { ok: false; reason: string };

/** Explicit directive, else the ticket's link, else #0 for a Ready ticket, else none (the dispatcher refuses). */
function pickDirective(db: DatabaseSync, ticket: WorkbenchTicket, explicit: number | undefined): number | undefined {
  if (explicit !== undefined) return explicit;
  const linked = getTicketDirective(db, ticket.id);
  if (linked !== undefined) return linked;
  return ticket.status === READY_STATUS ? READY_QUEUE_DIRECTIVE_ID : undefined;
}

/**
 * Directive #0 is the Ready queue's authorization (Kevin or triage moved the ticket to Ready), so Leon may not use it
 * to self-authorize: refused unless the ticket is Ready, and an explicit #0 is refused when the
 * ticket is already linked to another directive. Returns the refusal reason, or undefined.
 */
function refuseDirectiveZero(db: DatabaseSync, ticket: WorkbenchTicket, explicit: number | undefined, resolved: number | undefined): string | undefined {
  if (resolved !== READY_QUEUE_DIRECTIVE_ID) return undefined;
  if (ticket.status !== READY_STATUS) return `directive #0 covers only Ready tickets (ticket is ${fenceUntrusted('workbench', ticket.status)})`;
  if (explicit !== READY_QUEUE_DIRECTIVE_ID) return undefined;
  const linked = getTicketDirective(db, ticket.id);
  if (linked !== undefined && linked !== READY_QUEUE_DIRECTIVE_ID) return `ticket is linked to directive ${linked}; dispatch it under that directive`;
  return undefined;
}

/**
 * The directive a dispatch of this ticket would run under, or why it cannot be dispatched.
 * Shared by Leon's dispatch tool and the Ready candidate list so both apply the same authority.
 * Whether that directive exists and is still active is the dispatch guard's call (checkDispatch).
 */
export function resolveDispatchDirective(db: DatabaseSync, ticket: WorkbenchTicket, explicit: number | undefined): DirectiveResolution {
  const directiveId = pickDirective(db, ticket, explicit);
  const refusal = refuseDirectiveZero(db, ticket, explicit, directiveId);
  if (refusal !== undefined) return { ok: false, reason: refusal };
  if (directiveId === undefined) return { ok: false, reason: NO_DIRECTIVE_REASON };
  return { ok: true, directiveId };
}

/**
 * BULLPEN-214: the run's claim never reached Workbench (timeouts after the client's retries). Unlike claim_failed it is
 * not a refusal, so refuseRepeatClaimFailure does not hold the ticket: it stays Ready and the next dispatch tries again.
 */
export const CLAIM_UNREACHABLE_OUTCOME = 'claim_unreachable';

/** Run outcomes that never started work on the ticket, so they never count toward the autonomous cap (BULLPEN-54). */
export const UNSTARTED_RUN_OUTCOMES = ['claim_failed', CLAIM_UNREACHABLE_OUTCOME, 'setup_failed'] as const;

const UNCOUNTED_RUN_OUTCOMES: readonly string[] = [...UNSTARTED_RUN_OUTCOMES, RELEASE_STOP_OUTCOME];

/**
 * True once the ticket has had AUTO_DISPATCH_CAP autonomous dispatches (`dispatch` events with `payload.auto`) in
 * the last 24 h that count (BULLPEN-54):
 * - a dispatch whose run ended claim_failed or setup_failed never started work, so it never counts, nor does
 *   a run that Kevin's /ship now stopped;
 * - the count starts again when someone other than Bullpen changed the ticket: its Workbench version is past the
 *   highest one Bullpen's own writes left it at (store/ticket-versions.ts). Seen at a dispatch, that dispatch is
 *   marked `reset` and only it and later ones count; seen now (`version`), nothing counts yet.
 * Bullpen's own writes (claims, finalize, releases, Leon's or Tess's edits and comments) never reset the count.
 * `version` is the ticket's current Workbench version; undefined (unknown) resets nothing.
 */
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

/**
 * A ticket of Bullpen itself: in Workbench project SELF_PROJECT, or in the Workbench project of the managed
 * project named SELF_PROJECT (whatever its Workbench id). Shared by the dispatch gate and Leon's edit refusal.
 */
export function isSelfTicket(ticket: WorkbenchTicket, projects: readonly ProjectConfig[]): boolean {
  if (ticket.projectId === SELF_PROJECT) return true;
  return projects.some((project) => project.workbenchProject === ticket.projectId && project.name === SELF_PROJECT);
}

/**
 * Bullpen may deploy itself, so a ticket in the Bullpen project is dispatched only when its Workbench
 * `created_by` is trusted (SELF_TRUSTED_CREATORS plus BULLPEN_SELF_TRUSTED_CREATORS) and, after Workbench's auth
 * cutover (BENCH-85), Workbench authenticated it or the ticket predates the cutover (src/creator-auth.ts). The same rule
 * holds for every other protected project (Workbench, kegclaude, infra: see PROTECTED_PROJECTS). Keyed on the ticket's
 * Workbench project and on the Bullpen project name, so it holds whichever the dispatch path sees.
 * Returns the refusal reason, or undefined (other projects are unaffected).
 */
export function refuseUntrustedSelfTicket(
  ticket: WorkbenchTicket,
  projectName: string,
  projects: readonly ProjectConfig[],
  extraTrustedCreators: readonly string[],
  cutover: AuthCutover,
): string | undefined {
  const self = isSelfTicket(ticket, projects) || projectName === SELF_PROJECT;
  const protectedName = self ? SELF_PROJECT : (protectedProjectOfTicket(ticket, projects) ?? (PROTECTED_PROJECTS.includes(projectName) ? projectName : undefined));
  if (protectedName === undefined) return undefined;
  if (!SELF_TRUSTED_CREATORS.includes(ticket.createdBy) && !extraTrustedCreators.includes(ticket.createdBy)) {
    return self ? SELF_UNTRUSTED_REASON : protectedUntrustedReason(protectedName);
  }
  if (creatorNameBelievable(ticket, cutover)) return undefined;
  return self ? SELF_UNAUTHENTICATED_REASON : protectedUnauthenticatedReason(protectedName);
}

/** Reason prefix when a ticket still waits on other tickets; the ids follow. */
export const UNMET_DEPENDENCIES_REASON = 'waiting_on_dependencies';

/**
 * A ticket whose Workbench dependencies are not all done cannot be claimed (Workbench refuses the claim),
 * so it is never offered or dispatched: the run would only end claim_failed. Returns the refusal reason.
 * BULLPEN-318: a dependency Bullpen only inferred (`inferred`, upper-case ids) is marked `(inferred)` in it.
 */
export function refuseUnmetDependencies(ticket: WorkbenchTicket, inferred: ReadonlySet<string> = new Set()): string | undefined {
  const waitingOn = (ticket.blockedBy ?? []).map((id) => (inferred.has(id) ? `${id} (inferred)` : id));
  if (waitingOn.length > 0) return `${UNMET_DEPENDENCIES_REASON}: ${waitingOn.join(', ')}`;
  // BULLPEN-164: only `blocked_by` says a claim is refused. Workbench's `dependencies_resolved` is false on every
  // ordinary Ready ticket (true only for a Blocked ticket whose dependencies finished), so it is never read here.
  return undefined;
}

/** BULLPEN-156: reason prefix when the ticket is a parent with unfinished subtickets; the ids follow. */
export const OPEN_SUBTICKETS_REASON = 'waiting_on_subtickets';
/** BULLPEN-156: Workbench shows a live claim lease on the ticket (Bullpen's own run would have made its project busy). */
export const CLAIMED_ELSEWHERE_REASON = 'claimed_by_another_agent';
/** BULLPEN-156: reason prefix when the last claim of this ticket failed and the ticket has not changed since. */
export const CLAIM_FAILED_UNCHANGED_REASON = 'claim_failed_unchanged';
/**
 * BULLPEN-156: how long a failed claim keeps an unchanged ticket out. A dependency or subticket finishing does not
 * change the waiting ticket's own version, so without a limit such a ticket would never be tried again.
 */
export const CLAIM_FAILED_RETRY_MS = 6 * 60 * 60 * 1000;
/** BULLPEN-156: the reason codes (prefixes) of a ticket left out because Workbench would refuse its claim. */
export const UNCLAIMABLE_REASONS: readonly string[] = [UNMET_DEPENDENCIES_REASON, OPEN_SUBTICKETS_REASON, CLAIMED_ELSEWHERE_REASON, CLAIM_FAILED_UNCHANGED_REASON];

/**
 * BULLPEN-156: a ticket Workbench would refuse to claim, from what it already reports: dependencies not done, a
 * subticket not finished (`openSubtickets`, upper-case ids, from the project's open tasks), or a live claim lease.
 * Each refused claim cost a dispatch slot and a run record that ended claim_failed. Returns the refusal reason.
 */
export function refuseUnclaimableTicket(ticket: WorkbenchTicket, openSubtickets: readonly string[], inferred?: ReadonlySet<string>): string | undefined {
  const dependencyRefusal = refuseUnmetDependencies(ticket, inferred);
  if (dependencyRefusal !== undefined) return dependencyRefusal;
  if (openSubtickets.length > 0) return `${OPEN_SUBTICKETS_REASON}: ${openSubtickets.join(', ')}`;
  return ticket.claimActive === true ? CLAIMED_ELSEWHERE_REASON : undefined;
}

/** Statuses in which a subticket no longer holds its parent back. */
const FINISHED_STATUSES: readonly string[] = ['done', 'cancelled'];

/**
 * BULLPEN-156: unfinished subtickets (at any depth) by upper-case ancestor id, from the project's open tasks (one listing per project),
 * since Workbench refuses to claim a parent before its subtickets are done. Nothing is listed when `known` (the
 * tickets already read) is empty. If the listing fails, only `known` is used: a subticket outside it is missed, the
 * parent's claim fails once, and refuseRepeatClaimFailure then holds the parent.
 */
export async function openSubticketsOf(workbench: Pick<WorkbenchClient, 'listTasks'>, workbenchProject: string, known: WorkbenchTicket[]): Promise<Map<string, string[]>> {
  if (known.length === 0) return new Map();
  let open: WorkbenchTicket[] = known;
  try {
    open = await workbench.listTasks(workbenchProject, 'active');
  } catch {
    // Best effort, as said above.
  }
  // Workbench checks every descendant, not only direct children, so an open grandchild holds each ancestor
  // reachable through the listed tasks (BULLPEN-156).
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

/**
 * BULLPEN-156: after a claim failure, the ticket is not dispatched again until its Workbench version moves past the
 * version it had at that dispatch (and past Bullpen's own last write, noted at the run's end), or until
 * CLAIM_FAILED_RETRY_MS has passed. Only the ticket's latest dispatch counts: a later run that claimed clears it.
 */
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

/**
 * Workbench labels that mark a ticket as needing Kevin's hands (vault, GitHub settings, host work, Mac tooling).
 * Compared trimmed and case-insensitively.
 */
export const HUMAN_ONLY_LABELS: readonly string[] = ['human-step', 'human-only'];
export const HUMAN_ONLY_REASON = 'ticket is labelled human-step or human-only: it needs Kevin\'s hands; Leon may comment or draft steps, but Bullpen never claims or dispatches it';

/** True when the ticket carries a HUMAN_ONLY_LABELS label, in any project. */
export function isHumanOnlyTicket(ticket: Pick<WorkbenchTicket, 'labels'>): boolean {
  return (ticket.labels ?? []).some((label) => HUMAN_ONLY_LABELS.includes(label.trim().toLowerCase()));
}

/**
 * A human-step or human-only ticket is never offered, dispatched or claimed, in any project, whoever asks
 * (Kevin included: he does the work himself). Only new dispatches and claims check it; a label added while a
 * run is in flight does not stop that run. Returns the refusal reason, or undefined.
 */
export function refuseHumanOnlyTicket(ticket: Pick<WorkbenchTicket, 'labels'>): string | undefined {
  return isHumanOnlyTicket(ticket) ? HUMAN_ONLY_REASON : undefined;
}

export const WORKBENCH_HOLD_REASON = 'ticket is labelled hold or on-hold in Workbench: no start, retry or approval takes it until the label is removed';

/**
 * BULLPEN-282: a Workbench hold label keeps the ticket out of every start, in any project and whoever asks (Kevin
 * included: removing the label is how he lifts it), checked before anything is minted or claimed and again on the
 * claim. Returns the refusal reason, or undefined.
 */
export function refuseWorkbenchHold(ticket: Pick<WorkbenchTicket, 'labels'>): string | undefined {
  return hasWorkbenchHoldLabel(ticket.labels) ? WORKBENCH_HOLD_REASON : undefined;
}

/** The label refusal every start path checks first: a human-only label, then a Workbench hold label (BULLPEN-282). */
export function refuseLabelledTicket(ticket: Pick<WorkbenchTicket, 'labels'>): string | undefined {
  return refuseHumanOnlyTicket(ticket) ?? refuseWorkbenchHold(ticket);
}

/** The label that stops the ticket, exactly as Workbench stores it (the match ignores case and surrounding spaces). */
export function stoppingLabel(ticket: Pick<WorkbenchTicket, 'labels'>): string | undefined {
  return (ticket.labels ?? []).find((label) => {
    const normal = label.trim().toLowerCase();
    return HUMAN_ONLY_LABELS.includes(normal) || hasWorkbenchHoldLabel([normal]);
  });
}

/** One agent-owned wait that Workbench ends itself once the label is gone; Bullpen does not start the ticket before then. */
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

/** A start approval does not put supervised Workbench work in the unattended queue. */
export function refuseSupervisedStart(project: ProjectConfig, ticket: WorkbenchTicket): string | undefined {
  return isWorkbenchProject(project) && hasHumanHold(ticket) ? 'Workbench ticket has a human-held label' : undefined;
}
