import { recordPrototypeChange } from '../store/prototypes.js';
import { createHash } from 'node:crypto';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { CreateTicketInput, OwnerMessageRecord, WorkbenchTicket } from '../clients/workbench.js';
import { isProtectedProject, isSelfTicket, protectedProjectOfTicket } from '../dispatch-authority.js';
import { directiveLabel, getDirective, linkTicket } from '../directives.js';
import { appendEvent } from '../store/events.js';
import { CAPTURE_LABEL, CAPTURE_SOURCE, isParkedCapture } from '../capture.js';
import type { ProjectConfig } from '../config.js';
import { fenceUntrusted } from '../untrusted.js';
import { namesTicket } from '../usage/override.js';
import type { TurnOrigin } from './turn-context.js';
import { defineTool, LEON_ACTOR, requireManagedTicket, resolveProject } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';
import { buildHandoffTools } from './tools-handoffs.js';
import { answeredOf, answerAllows, isClearWord, mayBeClose, speaksAgainstClose } from './kevin-words.js';
import { askForWord, confirmedByButton } from './word-ask.js';
import type { WordRequest } from './word-ask.js';
import { closingStatus } from './ticket-decisions.js';
import { closeWithRecord, reopenClosed, securityCloseRefusal, undoRefusal } from './ticket-close.js';
import type { CloseDeps, ClosingStatus } from './ticket-close.js';
import { kevinAnswerOf, withdrawnBecause } from '../off-kevin-list.js';
import type { OffKevinList } from '../off-kevin-list.js';
import type { Redactor } from '../store/redact.js';
import { isKevinsBlocker } from '../kevin-hold.js';
import { kevinCloses } from './kevin-words.js';

const IDEMPOTENCY_PREFIX = 'leon-';
const OUTSIDE_IDEMPOTENCY_PREFIX = 'outside-';
const OUTSIDE_PROTECTED_REFUSAL = 'refused: a ticket from a forwarded message or a voice note cannot be filed in a protected project; ask Kevin to type what he wants filed';
const OUTSIDE_P0_REFUSAL = "refused: P0 needs Kevin's own typed message, not a forwarded message or a voice note; file it without a priority, or ask him to type it";
const OUTSIDE_EDIT_REFUSAL = "refused: a forwarded message or a voice note cannot rewrite a ticket's text; ask Kevin to type the change";
const OUTSIDE_PARKED_NOTE = 'Parked, not Ready: it came from a forwarded message or a voice note, so Bullpen asks Kevin before anything starts it. Tell him so.';
const DEFAULT_NEW_STATUS = 'ready';
const READY_QUEUE_DIRECTIVE_ID = 0;
const RESERVED_DIRECTIVE_ERROR = 'directive #0 is reserved for tickets moved to Ready by Kevin or triage';
const NEEDS_SPEC_STATUS = 'needs_spec';
const SELF_TICKET_EDIT_REFUSAL = "refused: Bullpen's own tickets can only be edited by Kevin or the self-audit";
function protectedEditRefusal(name: string): string {
  return `refused: tickets in protected project ${name} can only be edited by Kevin or the self-audit`;
}
const READY_STATUS = 'ready';
const MAX_PRIORITY = 3;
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
  status: z.enum(['needs_spec', 'cancelled', 'done']).optional(),
  reason: z.string().min(1).max(1000).optional().describe('Why the ticket is closed; required with status done or cancelled'),
  priority: z.number().int().min(URGENT_PRIORITY).max(MAX_PRIORITY).optional().describe(PRIORITY_DESCRIPTION),
};

export const REOPEN_TICKET_SHAPE = {
  id: z.string().min(1).describe('A ticket Bullpen closed, to put back as it was'),
};

export const GET_TICKET_SHAPE = {
  id: z.string().min(1).describe('Workbench ticket id, in any project (e.g. VIVI-74)'),
};

export const MAX_DEPENDENCIES_READ = 10;

export const COMMENT_TICKET_SHAPE = {
  id: z.string().min(1).describe('Workbench ticket id in a managed project'),
  body: z.string().min(1).max(8000).describe('The comment, e.g. the exact steps or script Kevin should run'),
  to: z.string().trim().min(1).max(100).optional().describe('Who must act on it; Kevin when left out'),
};

export const LIST_QUEUE_SHAPE = {
  project: z.string().min(1).describe('Bullpen project name, e.g. overpour'),
};

type UpdateTicketInput = z.output<z.ZodObject<typeof UPDATE_TICKET_SHAPE>>;

export function ticketIdempotencyKey(project: string, title: string, directiveId: number): string {
  const digest = createHash('sha256').update(JSON.stringify([project, title, directiveId])).digest('hex');
  return `${IDEMPOTENCY_PREFIX}${digest}`;
}

function ownerMessageOf(origin: TurnOrigin): OwnerMessageRecord | undefined {
  if (origin.kind !== 'kevin_telegram' || origin.sentAt === undefined) return undefined;
  const spoken = origin.voice === true ? 'voice' : 'typed';
  return { messageId: origin.messageId, sentAt: origin.sentAt, text: origin.text, form: origin.forwarded === true ? 'forwarded' : spoken };
}

function isOutsideTurn(origin: TurnOrigin): boolean {
  return origin.kind === 'kevin_telegram' && (origin.voice === true || origin.forwarded === true);
}

type CreateTicket = z.output<z.ZodObject<typeof CREATE_TICKET_SHAPE>>;

function newTicketInput(project: ProjectConfig, input: CreateTicket, origin: TurnOrigin): CreateTicketInput {
  const ownerMessage = ownerMessageOf(origin);
  const base = {
    ...(ownerMessage === undefined ? {} : { ownerMessage }),
    projectId: project.workbenchProject,
    title: input.title,
    description: input.description,
    acceptance: input.acceptance,
    ...(input.priority === undefined ? {} : { priority: input.priority }),
  };
  const labels = [directiveLabel(input.directive_id)];
  const key = ticketIdempotencyKey(input.project, input.title, input.directive_id);
  if (!isOutsideTurn(origin)) return { ...base, labels, status: input.status, idempotencyKey: key };
  return { ...base, labels: [...labels, CAPTURE_LABEL], status: 'needs_spec', source: CAPTURE_SOURCE, idempotencyKey: `${OUTSIDE_IDEMPOTENCY_PREFIX}${key}` };
}

function outsideFilingRefusal(origin: TurnOrigin, project: ProjectConfig, priority: number | undefined): string | undefined {
  if (!isOutsideTurn(origin)) return undefined;
  if (isProtectedProject(project)) return OUTSIDE_PROTECTED_REFUSAL;
  return priority === URGENT_PRIORITY ? OUTSIDE_P0_REFUSAL : undefined;
}

function rewritesText(input: UpdateTicketInput): boolean {
  return [input.title, input.description, input.acceptance].some((text) => text !== undefined);
}

function outsideEditRefusal(origin: TurnOrigin, ticket: WorkbenchTicket, input: UpdateTicketInput): string | undefined {
  return isOutsideTurn(origin) && ticket.externalSource !== true && rewritesText(input) ? OUTSIDE_EDIT_REFUSAL : undefined;
}

function summarize(ticket: WorkbenchTicket): string {
  const summary = { id: ticket.id, title: ticket.title, status: ticket.status, version: ticket.version, labels: ticket.labels };
  return fenceUntrusted('workbench', JSON.stringify(summary));
}

function requireActiveDirective(deps: LeonToolDeps, directiveId: number): void {
  const directive = getDirective(deps.db, directiveId);
  if (directive === undefined) throw new Error(`directive ${directiveId} does not exist`);
  if (!directive.active) throw new Error(`directive ${directiveId} is not active`);
}

function needsSpecRefusal(ticket: WorkbenchTicket, input: UpdateTicketInput): string | undefined {
  if (input.status !== NEEDS_SPEC_STATUS || ticket.status === READY_STATUS) return undefined;
  return `refused: a ticket can only be moved back to needs_spec from ready (ticket is ${fenceUntrusted('workbench', ticket.status)}); needs_spec tickets are re-triaged`;
}

async function priorityRefusal(deps: LeonToolDeps, priority: number | undefined, p0: WordRequest, ticketId?: string): Promise<string | undefined> {
  if (priority === undefined) return undefined;
  if (deps.ticketPriority !== true) return PRIORITY_OFF_REFUSAL;
  if (priority !== URGENT_PRIORITY) return undefined;
  const origin = deps.turn.current();
  if (kevinAskedForP0(origin, ticketId) || confirmedByButton(origin, 'p0', p0.subject)) return undefined;
  const asked = await askForWord(deps, p0, P0_REFUSAL.replace('refused: ', ''));
  return asked;
}

function kevinAskedForP0(origin: TurnOrigin, ticketId: string | undefined): boolean {
  if (origin.kind !== 'kevin_telegram' || origin.tapped === true || origin.voice === true) return false;
  if (!P0_PHRASE.test(origin.text) || NEGATION.test(origin.text) || !isClearWord(origin)) return false;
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

function closeDeps(deps: LeonToolDeps): CloseDeps {
  return { db: deps.db, redactor: deps.redactor, workbench: deps.workbench, now: deps.now ?? (() => new Date()) };
}

function refuseClose(deps: LeonToolDeps, ticket: string, cause: string, text: string): string {
  appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', ticket, payload: { tool: 'update_ticket', reason: cause } });
  return text;
}

function closeGrounds(redactor: Redactor, origin: TurnOrigin, ticket: string, status: ClosingStatus, reason: string): OffKevinList {
  const id = ticket.toUpperCase();
  const answered = answeredOf(origin);
  const tappedClose = answered?.tickets.includes(id) === true && answered.closes === status ? answered.option : undefined;
  const typedClose = origin.kind === 'kevin_telegram' && origin.tapped !== true && namesTicket(origin.text, id) && closingStatus(origin.text, id) === status ? origin.text : undefined;
  const words = tappedClose ?? typedClose;
  const said = words === undefined ? undefined : kevinAnswerOf(redactor, origin, words);
  return said ?? withdrawnBecause(redactor, `Leon closed it as ${status}: ${reason}`);
}

async function closeTicket(deps: LeonToolDeps, origin: TurnOrigin, input: UpdateTicketInput, status: ClosingStatus): Promise<string> {
  const verb = status === 'done' ? 'complete' : 'cancel';
  const id = input.id.toUpperCase();
  const askToClose = async (cause: string, why: string): Promise<string> => {
    refuseClose(deps, input.id, cause, why);
    const label = status === 'done' ? `Mark ${id} done` : `Cancel ${id}`;
    const call = `update_ticket ${JSON.stringify({ id, status, reason: input.reason ?? 'Kevin confirmed' })} with the current version`;
    return askForWord(deps, { action: status === 'done' ? 'close_done' : 'close_cancelled', subject: id, label, call, ticket: id }, why);
  };
  if (!answerAllows(origin, verb, input.id)) {
    return askToClose(`answer_did_not_${verb}`, `Kevin's answer did not say to ${verb} this ticket: ask him to type "${verb} ${input.id}"`);
  }
  if (origin.kind === 'kevin_telegram' && origin.voice === true) {
    return askToClose('voice', 'a voice message cannot close a ticket; ask Kevin to type it');
  }
  if (input.reason === undefined) return 'refused: closing a ticket needs a reason';
  if (Object.keys(buildPatch(input)).length > 1) return 'refused: close a ticket on its own, with no other change';
  const state = await deps.workbench.getTicketState(input.id);
  const secured = securityCloseRefusal(state.ticket);
  if (secured !== undefined) return refuseClose(deps, input.id, 'security', `refused: ${secured}`);
  const irreversible = undoRefusal(state.ticket.status);
  if (irreversible !== undefined) return `refused: ${irreversible}`;
  if (state.claimActive === true) return 'refused: an agent holds this ticket; stop it first';
  if (state.ticket.version !== input.version) return `refused: ${input.id} is at version ${state.ticket.version}; read it again`;
  const offKevinList = closeGrounds(deps.redactor, origin, state.ticket.id, status, input.reason);
  const kevinSaid = kevinCloses(origin, status, input.id);
  if (!kevinSaid && isKevinsBlocker(state.blocker)) return askToClose('kevin_hold', `${input.id} waits on Kevin: ask him to type "${verb} ${input.id}"`);
  const unsaid = state.ticket.status === READY_STATUS ? !mayBeClose(origin, input.id) : speaksAgainstClose(origin, input.id);
  if (!kevinSaid && unsaid) return askToClose('no_word', `Kevin has not clearly said to ${verb} ${input.id}`);
  await closeWithRecord(closeDeps(deps), state, { status, actor: 'leon', reason: input.reason, offKevinList, kevinSaid }, `Reason: ${input.reason}.`);
  return `${input.id} closed as ${status}; reopen_ticket undoes it`;
}

export function buildTicketTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const createTicket = defineTool(
    deps,
    'create_ticket',
    { ownerWord: 'p0' },
    'Create a Workbench ticket under a directive. Every ticket must name the directive it serves. Optional priority 0-3; P0 only when Kevin\'s own typed message asks for P0.',
    CREATE_TICKET_SHAPE,
    async (input) => {
      if (input.directive_id === READY_QUEUE_DIRECTIVE_ID) throw new Error(RESERVED_DIRECTIVE_ERROR);
      const origin = deps.turn.current();
      const project = resolveProject(deps.projects, input.project);
      const outsideRefusal = outsideFilingRefusal(origin, project, input.priority);
      if (outsideRefusal !== undefined) return outsideRefusal;
      const p0Subject = JSON.stringify(input);
      const priorityDenied = await priorityRefusal(deps, input.priority, { action: 'p0', subject: p0Subject, label: 'File it as P0', call: `create_ticket ${JSON.stringify(input)}`, detail: input.title });
      if (priorityDenied !== undefined) return priorityDenied;
      requireActiveDirective(deps, input.directive_id);
      const ticket = await deps.workbench.createTicket(newTicketInput(project, input, origin));
      const outside = isOutsideTurn(origin);
      if (outside && !isParkedCapture(ticket, project.workbenchProject)) throw new Error(`Workbench returned ${ticket.id}, which is not a parked capture`);
      linkTicket(deps.db, ticket.id, input.directive_id);
      if (project.prototype !== undefined && origin.kind === 'kevin_telegram') recordPrototypeChange(deps.db, ticket.id, project.prototype, new Date());
      return outside ? `${summarize(ticket)}\n${OUTSIDE_PARKED_NOTE}` : summarize(ticket);
    },
  );

  const updateTicket = defineTool(
    deps,
    'update_ticket',
    { ownerWord: ['close', 'p0'] },
    'Edit an unclaimed ticket in a managed project (title, description, acceptance, priority 0-3 with P0 only when Kevin\'s typed message asks for it, or status needs_spec), or close it (status done or cancelled, with a reason, nothing else in the call). Any project can be closed this way except security tickets (a ticket Kevin holds by label can be cancelled, but is done only on his answer); protected projects still cannot be edited. Needs the current version.',
    UPDATE_TICKET_SHAPE,
    async (input) => {
      const current = await requireManagedTicket(deps, input.id);
      const origin = deps.turn.current();
      if (input.status === 'cancelled' || input.status === 'done') return closeTicket(deps, origin, input, input.status);
      if (isSelfTicket(current, deps.projects)) return SELF_TICKET_EDIT_REFUSAL;
      const protectedName = protectedProjectOfTicket(current, deps.projects);
      if (protectedName !== undefined) return protectedEditRefusal(protectedName);
      const id = current.id.toUpperCase();
      const refusal = outsideEditRefusal(origin, current, input) ?? needsSpecRefusal(current, input) ?? await priorityRefusal(deps, input.priority, { action: 'p0', subject: JSON.stringify({ ...input, id, version: undefined }), label: `Make ${id} P0`, call: `update_ticket ${JSON.stringify(input)}`, ticket: id }, input.id);
      if (refusal !== undefined) return refusal;
      const ticket = await deps.workbench.updateTicket(input.id, input.version, buildPatch(input));
      return summarize(ticket);
    },
  );

  const reopenTicket = defineTool(
    deps,
    'reopen_ticket',
    { ownerWord: 'reopen' },
    'Undo a close Bullpen made: put the ticket back as it was. Only while handling a typed message from Kevin.',
    REOPEN_TICKET_SHAPE,
    async (input) => {
      const origin = deps.turn.current();
      const typed = origin.kind === 'kevin_telegram' && origin.tapped !== true && namesTicket(origin.text, input.id) && isClearWord(origin);
      const id = input.id.toUpperCase();
      if (!typed && !confirmedByButton(origin, 'reopen', id)) {
        return askForWord(deps, { action: 'reopen', subject: id, label: `Reopen ${id}`, call: `reopen_ticket ${JSON.stringify({ id })}`, ticket: id }, `reopening needs a typed message from Kevin that names ${input.id}`);
      }
      await requireManagedTicket(deps, input.id);
      return reopenClosed(closeDeps(deps), input.id);
    },
  );

  const listQueue = defineTool(
    deps,
    'list_queue',
    { ownerWord: 'none' },
    "List one project's Ready tickets in Workbench. Call it once per project to see every queue.",
    LIST_QUEUE_SHAPE,
    async (input) => {
      const project = resolveProject(deps.projects, input.project);
      const tickets = await deps.workbench.listReady(project.workbenchProject);
      const compact = tickets.map((ticket) => ({ id: ticket.id, title: ticket.title, version: ticket.version, labels: ticket.labels, ...(ticket.dispatchHold === undefined ? {} : { dispatchHold: ticket.dispatchHold }) }));
      return fenceUntrusted('workbench', JSON.stringify(compact));
    },
  );

  const getTicket = defineTool(
    deps,
    'get_ticket',
    { ownerWord: 'none' },
    'Read one Workbench ticket in any project (managed or not): status, description, acceptance, and each dependency with its title and status. Read-only.',
    GET_TICKET_SHAPE,
    async (input) => getTicketView(deps, input.id),
  );

  const commentTicket = defineTool(
    deps,
    'comment_ticket',
    { ownerWord: 'none' },
    'Add a comment to a ticket in a managed project, e.g. the steps or script Kevin should run on a human-step or human-only ticket. Never claims or changes the ticket.',
    COMMENT_TICKET_SHAPE,
    async (input) => {
      const ticket = await requireManagedTicket(deps, input.id);
      await deps.workbench.comment(ticket.id, input.body, { type: 'note', to: input.to ?? 'Kevin' });
      return `commented on ${ticket.id}`;
    },
  );

  const isProtected = (ticket: WorkbenchTicket): boolean => protectedProjectOfTicket(ticket, deps.projects) !== undefined;
  return [createTicket, updateTicket, reopenTicket, listQueue, getTicket, commentTicket, ...buildHandoffTools(deps, isProtected)];
}
