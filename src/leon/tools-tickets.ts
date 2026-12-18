import { recordPrototypeChange } from '../store/prototypes.js';
import { createHash } from 'node:crypto';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { isProtectedTicket, isSelfTicket, protectedProjectOfTicket } from '../dispatch-authority.js';
import { handoffListText, markHandoff, refreshHandoffs } from '../handoffs.js';
import { endedHandoffsSince } from '../store/handoffs.js';
import { directiveLabel, getDirective, linkTicket } from '../directives.js';
import { appendEvent } from '../store/events.js';
import { fenceUntrusted } from '../untrusted.js';
import { namesTicket } from '../usage/override.js';
import type { TurnOrigin } from './turn-context.js';
import { defineTool, LEON_ACTOR, requireManagedTicket, resolveProject } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

const IDEMPOTENCY_PREFIX = 'leon-';
const DEFAULT_NEW_STATUS = 'ready';
/** Directive #0 ("work the Ready queue") covers Ready tickets (moved there by Kevin or by triage), never ones Leon creates. */
const READY_QUEUE_DIRECTIVE_ID = 0;
const RESERVED_DIRECTIVE_ERROR = 'directive #0 is reserved for tickets moved to Ready by Kevin or triage';
const NEEDS_SPEC_STATUS = 'needs_spec';
/** The dispatch gate trusts a Bullpen ticket's creator, so Leon must not be able to rewrite one and dispatch it. */
const SELF_TICKET_EDIT_REFUSAL = "refused: Bullpen's own tickets can only be edited by Kevin or the self-audit";
/** Tickets of the other protected projects (Workbench, kegclaude) are edited only by Kevin or the self-audit too. */
function protectedEditRefusal(name: string): string {
  return `refused: tickets in protected project ${name} can only be edited by Kevin or the self-audit`;
}
const READY_STATUS = 'ready';
const MAX_PRIORITY = 3;
/** P0 jumps the usage pacer, so only Kevin's own message may ask for it; untrusted text must not escalate a ticket. */
const URGENT_PRIORITY = 0;
const PRIORITY_OFF_REFUSAL = 'refused: setting a ticket priority is not enabled (BULLPEN_TICKET_PRIORITY)';
const P0_REFUSAL = "refused: P0 needs Kevin's own typed message that asks for P0 (and, to change a ticket, names it)";
const P0_PHRASE = /\b(p0|p-0|priority 0|priority zero)\b/i;
const NEGATION = /\b(don['’]?t|do not|never|not|no)\b/i;
const PRIORITY_DESCRIPTION = 'Optional priority 0-3 (P0 to P3). P0 only when Kevin\'s own typed message asks for P0.';

export const CREATE_TICKET_SHAPE = {
  project: z.string().min(1).describe('Bullpen project name, e.g. overpour'),
  title: z.string().min(1),
  description: z.string(),
  acceptance: z.string(),
  directive_id: z.number().int().min(0).describe('The directive this work traces to (required)'),
  status: z.enum(['needs_spec', 'ready']).default(DEFAULT_NEW_STATUS)
    .describe('ready by default; needs_spec only when an agent would have to guess what to build or what done looks like'),
  priority: z.number().int().min(URGENT_PRIORITY).max(MAX_PRIORITY).optional().describe(PRIORITY_DESCRIPTION),
};

export const UPDATE_TICKET_SHAPE = {
  id: z.string().min(1),
  version: z.number().int(),
  title: z.string().min(1).optional(),
  description: z.string().optional(),
  acceptance: z.string().optional(),
  status: z.enum(['needs_spec', 'cancelled']).optional(),
  priority: z.number().int().min(URGENT_PRIORITY).max(MAX_PRIORITY).optional().describe(PRIORITY_DESCRIPTION),
};

/** BULLPEN-176: Leon hands a ticket off to Kevin's foreground agent on Kevin's ask. */
export const HAND_OFF_TICKET_SHAPE = {
  ticket: z.string().min(1).describe('Workbench ticket id in a managed project, e.g. SITE-68'),
  why: z.string().min(1).max(300).describe("Why it goes to Kevin's laptop agent, in Kevin's words (e.g. design work he drives himself)"),
  done: z.array(z.string().min(1).max(500)).max(10).optional().describe('What is already done that his agent can reach: commits, pushed branches, files, screenshots'),
  constraints: z.array(z.string().min(1).max(500)).max(10).optional().describe('What his agent must keep to, beyond the defaults'),
};
const HANDOFF_NEEDS_KEVIN = "hand-offs are set only while handling a message from Kevin in which he asks for it; a coordinator hands off by itself and Kevin has the button on blocked-ticket questions";
/** Hand-offs that left Kevin's list this recently are shown under the open ones. */
const RECENT_HANDOFF_END_MS = 7 * 24 * 60 * 60 * 1000;

export const GET_TICKET_SHAPE = {
  id: z.string().min(1).describe('Workbench ticket id, in any project (e.g. VIVI-74)'),
};

/** Dependencies read per get_ticket call; the rest are named by id only. */
export const MAX_DEPENDENCIES_READ = 10;

export const COMMENT_TICKET_SHAPE = {
  id: z.string().min(1).describe('Workbench ticket id in a managed project'),
  body: z.string().min(1).max(8000).describe('The comment, e.g. the exact steps or script Kevin should run'),
};

export const LIST_QUEUE_SHAPE = {
  project: z.string().min(1).describe('Bullpen project name, e.g. overpour'),
};

type UpdateTicketInput = z.output<z.ZodObject<typeof UPDATE_TICKET_SHAPE>>;

/** Stable across retries of the same request, so Workbench dedupes a repeated create. */
export function ticketIdempotencyKey(project: string, title: string, directiveId: number): string {
  const digest = createHash('sha256').update(JSON.stringify([project, title, directiveId])).digest('hex');
  return `${IDEMPOTENCY_PREFIX}${digest}`;
}

/** The ticket as Leon sees it: fenced, since title, status and labels come from Workbench. */
function summarize(ticket: WorkbenchTicket): string {
  const summary = { id: ticket.id, title: ticket.title, status: ticket.status, version: ticket.version, labels: ticket.labels };
  return fenceUntrusted('workbench', JSON.stringify(summary));
}

function requireActiveDirective(deps: LeonToolDeps, directiveId: number): void {
  const directive = getDirective(deps.db, directiveId);
  if (directive === undefined) throw new Error(`directive ${directiveId} does not exist`);
  if (!directive.active) throw new Error(`directive ${directiveId} is not active`);
}

/**
 * Moving a ticket to needs_spec hands it to Tess for triage, so Leon may only demote a Ready ticket: he can
 * never re-feed a blocked, cancelled or done ticket (or one from outside) to triage. Returns the refusal.
 */
function needsSpecRefusal(ticket: WorkbenchTicket, input: UpdateTicketInput): string | undefined {
  if (input.status !== NEEDS_SPEC_STATUS || ticket.status === READY_STATUS) return undefined;
  return `refused: a ticket can only be moved back to needs_spec from ready (ticket is ${fenceUntrusted('workbench', ticket.status)}); needs_spec tickets are re-triaged`;
}

/** Returns the refusal for a priority Leon may not set: the flag is off, or P0 outside Kevin's own message. */
function priorityRefusal(deps: LeonToolDeps, priority: number | undefined, ticketId?: string): string | undefined {
  if (priority === undefined) return undefined;
  if (deps.ticketPriority !== true) return PRIORITY_OFF_REFUSAL;
  if (priority === URGENT_PRIORITY && !kevinAskedForP0(deps.turn.current(), ticketId)) return P0_REFUSAL;
  return undefined;
}

/** Same bar as mayOverrideUsage: Kevin's own typed text (no tap, no voice), plainly asking for P0, no negation; an edit also names the ticket. */
function kevinAskedForP0(origin: TurnOrigin, ticketId: string | undefined): boolean {
  if (origin.kind !== 'kevin_telegram' || origin.tapped === true || origin.voice === true) return false;
  if (!P0_PHRASE.test(origin.text) || NEGATION.test(origin.text)) return false;
  return ticketId === undefined || namesTicket(origin.text, ticketId);
}

function buildPatch(input: UpdateTicketInput): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (input.title !== undefined) patch['title'] = input.title;
  if (input.description !== undefined) patch['description'] = input.description;
  if (input.acceptance !== undefined) patch['acceptance'] = input.acceptance;
  if (input.status !== undefined) patch['status'] = input.status;
  if (input.priority !== undefined) patch['priority'] = input.priority;
  return patch;
}

interface DependencyView {
  id: string;
  title?: string;
  status?: string;
  error?: string;
}

async function dependencyView(deps: LeonToolDeps, id: string): Promise<DependencyView> {
  try {
    const dependency = await deps.workbench.getTicket(id);
    return { id: dependency.id || id, title: dependency.title, status: dependency.status };
  } catch (error) {
    return { id, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Read-only: one ticket from any Workbench project, with each dependency's title and status. A dependency
 * that cannot be read is listed with its error rather than failing the whole read. All of it is fenced.
 */
async function getTicketView(deps: LeonToolDeps, id: string): Promise<string> {
  const ticket = await deps.workbench.getTicket(id);
  const dependsOn = ticket.dependsOn ?? [];
  const managed = deps.projects.find((project) => project.workbenchProject === ticket.projectId);
  const dependencies = await Promise.all(dependsOn.slice(0, MAX_DEPENDENCIES_READ).map((dependency) => dependencyView(deps, dependency)));
  const view = {
    id: ticket.id,
    workbenchProject: ticket.projectId,
    bullpenProject: managed?.name ?? null,
    title: ticket.title,
    status: ticket.status,
    version: ticket.version,
    priority: ticket.priority,
    labels: ticket.labels,
    createdBy: ticket.createdBy,
    description: ticket.description,
    acceptance: ticket.acceptance,
    dependsOn,
    blockedBy: ticket.blockedBy ?? [],
    dependencies,
    unreadDependencies: dependsOn.slice(MAX_DEPENDENCIES_READ),
  };
  return fenceUntrusted('workbench', JSON.stringify(view));
}

export function buildTicketTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const createTicket = defineTool(
    deps,
    'create_ticket',
    'Create a Workbench ticket under a directive. Every ticket must name the directive it serves. Optional priority 0-3; P0 only when Kevin\'s own typed message asks for P0.',
    CREATE_TICKET_SHAPE,
    async (input) => {
      if (input.directive_id === READY_QUEUE_DIRECTIVE_ID) throw new Error(RESERVED_DIRECTIVE_ERROR);
      const priorityDenied = priorityRefusal(deps, input.priority);
      if (priorityDenied !== undefined) return priorityDenied;
      requireActiveDirective(deps, input.directive_id);
      const project = resolveProject(deps.projects, input.project);
      const ticket = await deps.workbench.createTicket({
        projectId: project.workbenchProject,
        title: input.title,
        description: input.description,
        acceptance: input.acceptance,
        labels: [directiveLabel(input.directive_id)],
        status: input.status,
        ...(input.priority === undefined ? {} : { priority: input.priority }),
        idempotencyKey: ticketIdempotencyKey(input.project, input.title, input.directive_id),
      });
      linkTicket(deps.db, ticket.id, input.directive_id);
      // A change Kevin asks Leon for counts like one sent to the prototype's own bot: no run limit, and it is announced.
      if (project.prototype !== undefined && deps.turn.current().kind === 'kevin_telegram') recordPrototypeChange(deps.db, ticket.id, project.prototype, new Date());
      return summarize(ticket);
    },
  );

  const updateTicket = defineTool(
    deps,
    'update_ticket',
    'Edit an unclaimed ticket in a managed project (title, description, acceptance, priority 0-3 with P0 only when Kevin\'s typed message asks for it, or status needs_spec/cancelled). Status needs_spec only demotes a ready ticket. Needs the current version.',
    UPDATE_TICKET_SHAPE,
    async (input) => {
      const current = await requireManagedTicket(deps, input.id);
      const origin = deps.turn.current();
      if (input.status === 'cancelled' && origin.kind === 'kevin_telegram' && origin.voice === true) {
        appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', ticket: input.id, payload: { tool: 'update_ticket', reason: 'voice' } });
        return 'refused: a voice message cannot close a ticket; ask Kevin to type it';
      }
      if (isSelfTicket(current, deps.projects)) return SELF_TICKET_EDIT_REFUSAL;
      const protectedName = protectedProjectOfTicket(current, deps.projects);
      if (protectedName !== undefined) return protectedEditRefusal(protectedName);
      const refusal = needsSpecRefusal(current, input) ?? priorityRefusal(deps, input.priority, input.id);
      if (refusal !== undefined) return refusal;
      const ticket = await deps.workbench.updateTicket(input.id, input.version, buildPatch(input));
      return summarize(ticket);
    },
  );

  const listQueue = defineTool(
    deps,
    'list_queue',
    "List one project's Ready tickets in Workbench. Call it once per project to see every queue.",
    LIST_QUEUE_SHAPE,
    async (input) => {
      const project = resolveProject(deps.projects, input.project);
      const tickets = await deps.workbench.listReady(project.workbenchProject);
      const compact = tickets.map((ticket) => ({ id: ticket.id, title: ticket.title, version: ticket.version, labels: ticket.labels }));
      return fenceUntrusted('workbench', JSON.stringify(compact));
    },
  );

  const getTicket = defineTool(
    deps,
    'get_ticket',
    'Read one Workbench ticket in any project (managed or not): status, description, acceptance, and each dependency with its title and status. Read-only.',
    GET_TICKET_SHAPE,
    async (input) => getTicketView(deps, input.id),
  );

  // Labels are not checked: a human-step or human-only ticket may be commented on (steps drafted for Kevin), never claimed.
  const commentTicket = defineTool(
    deps,
    'comment_ticket',
    'Add a comment to a ticket in a managed project, e.g. the steps or script Kevin should run on a human-step or human-only ticket. Never claims or changes the ticket.',
    COMMENT_TICKET_SHAPE,
    async (input) => {
      const ticket = await requireManagedTicket(deps, input.id);
      await deps.workbench.comment(ticket.id, input.body);
      return `commented on ${ticket.id}`;
    },
  );

  const handOffTicket = defineTool(
    deps,
    'hand_off_ticket',
    "Hand a ticket off to Kevin's foreground (laptop) agent: Bullpen labels it handoff:foreground so nothing dispatches it (your dispatch, the heartbeat, Tess), posts a ready-to-paste brief on it and adds it to his hand-off list. Only while handling Kevin's message asking for it (instead of a hold for work he drives himself). Lifts your own hold on the ticket.",
    HAND_OFF_TICKET_SHAPE,
    async (input) => {
      if (deps.turn.current().kind !== 'kevin_telegram') {
        appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', ticket: input.ticket, payload: { tool: 'hand_off_ticket', reason: HANDOFF_NEEDS_KEVIN } });
        return `refused: ${HANDOFF_NEEDS_KEVIN}`;
      }
      const ticket = await requireManagedTicket(deps, input.ticket);
      const outcome = await markHandoff({
        db: deps.db, redactor: deps.redactor, workbench: deps.workbench, now: deps.now ?? (() => new Date()),
        isProtected: (candidate) => isProtectedTicket(candidate, deps.projects),
      }, { ticket: ticket.id, setBy: 'leon', why: input.why, done: input.done ?? [], constraints: input.constraints ?? [] });
      if (!outcome.ok) return `refused: ${outcome.reason}`;
      const notes = [outcome.liftedHold ? 'its hold was lifted' : undefined, outcome.commented ? undefined : 'the brief comment failed, so the brief is only in list_handoffs'].filter((note) => note !== undefined);
      return `handed off ${outcome.ticket} to Kevin's laptop agent${notes.length === 0 ? '' : ` (${notes.join('; ')})`}. It is in his hand-off list; do not ping him about it one by one.`;
    },
  );

  const listHandoffs = defineTool(
    deps,
    'list_handoffs',
    "Kevin's hand-off list: each ticket handed off to his foreground agent with its ready-to-paste brief, after Bullpen checks Workbench for ones his agent closed or commented on (those leave the list). Use it when he asks for his hand-offs; send the briefs he asks for.",
    {},
    async () => {
      const now = deps.now ?? (() => new Date());
      await refreshHandoffs({ db: deps.db, redactor: deps.redactor, workbench: deps.workbench, now });
      return fenceUntrusted('workbench', handoffListText(deps.db, endedHandoffsSince(deps.db, new Date(now().getTime() - RECENT_HANDOFF_END_MS))));
    },
  );

  return [createTicket, updateTicket, listQueue, getTicket, commentTicket, handOffTicket, listHandoffs];
}
