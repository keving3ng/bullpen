import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { ticketPrefixOf } from '../config.js';
import type { ProjectConfig } from '../config.js';
import { AUTO_CAP_REASON, isAutoDispatchCapped, isProtectedProject, NO_DIRECTIVE_REASON, READY_QUEUE_DIRECTIVE_ID, openSubticketsOf, refuseHumanOnlyTicket, refuseRepeatClaimFailure, refuseUnclaimableTicket, refuseUntrustedSelfTicket, resolveDispatchDirective } from '../dispatch-authority.js';
import { getDirective } from '../directives.js';
import { holdReasonSinceLastDispatch, refuseHeldTicket } from '../holds.js';
import { ruleFiredNotice } from '../messaging/notice-text.js';
import { summaryPhrase, ticketSummary } from '../store/ticket-summaries.js';
import { appendEvent } from '../store/events.js';
import { listRecentRuns } from '../store/runs.js';
import { askButtons } from '../messaging/ask-buttons.js';
import type { Notice } from '../messaging/notifier.js';
import { QUEUE_BUTTON_LABEL, QUEUE_DECLINE_LABEL, recordQueueApproval } from '../triage/queue-approval.js';
import { START_UNAPPROVED_REASON } from '../ticket-starts.js';
import { refuseUnapprovedExternalTicket, ticketFingerprint } from '../triage/approval.js';
import { fenceUntrusted } from '../untrusted.js';
import { mayOverrideUsage, mayOverrideUsageFor, OVERRIDE_REFUSAL } from '../usage/override.js';
import { defineTool, LEON_ACTOR, requireManagedTicket, resolveProject } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

const DEFAULT_RECENT_RUNS = 10;
const MAX_RECENT_RUNS = 50;

export const DISPATCH_SHAPE = {
  project: z.string().min(1).describe('Bullpen project name, e.g. overpour'),
  ticket: z.string().min(1).describe('Workbench ticket id'),
  directive_id: z.number().int().min(0).optional()
    .describe("Defaults to the ticket's linked directive, else #0 when the ticket is Ready. #0 only covers Ready tickets with no other directive"),
  override_usage: z.boolean().optional()
    .describe('Only when Kevin, in the message you are handling, names this ticket id and says to start it despite the usage limit'),
};

export const MESSAGE_COORDINATOR_SHAPE = {
  run_id: z.string().min(1),
  text: z.string().min(1),
};

export const STOP_COORDINATOR_SHAPE = {
  run_id: z.string().min(1),
  reason: z.string().min(1),
};

export const LIST_RUNS_SHAPE = {};

export const RECENT_RUNS_SHAPE = {
  project: z.string().min(1).optional().describe('Bullpen project name; all projects when omitted'),
  limit: z.number().int().min(1).max(MAX_RECENT_RUNS).default(DEFAULT_RECENT_RUNS),
};

/**
 * Sent by code, not Leon: the first dispatch of a ticket under a standing directive other than #0
 * tells Kevin the rule acted. The notifier dedupes on `<directive>:<ticket>` forever. A failed send is
 * logged and never undoes the dispatch.
 */
async function announceRuleFired(deps: LeonToolDeps, project: string, ticket: WorkbenchTicket, directiveId: number): Promise<void> {
  if (directiveId === READY_QUEUE_DIRECTIVE_ID) return;
  if (getDirective(deps.db, directiveId)?.kind !== 'standing') return;
  const text = ruleFiredNotice(directiveId, project, ticket.id, ticket.title, deps.projects.map(ticketPrefixOf));
  try {
    await deps.notify({ kind: 'rule_fired', ref: `${directiveId}:${ticket.id}`, text, tickets: [{ id: ticket.id, title: ticket.title }] });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'error', project, ticket: ticket.id, directive: directiveId, payload: { stage: 'rule_fired_notice', message } });
  }
}

/**
 * After a successful dispatch: when Kevin held this ticket since its last dispatch (the hold has since
 * expired or been released), tell Leon to say so in his reply, so a dispatch never quietly follows a hold.
 */
function priorHoldNote(deps: LeonToolDeps, ticket: string): string {
  const reason = holdReasonSinceLastDispatch(deps.db, ticket);
  if (reason === undefined) return '';
  return `\nnote: Kevin earlier held ${ticket} (${fenceUntrusted('leon', reason)}); that hold has expired or was released. Say so plainly in your reply.`;
}

/**
 * Workbench ids are `<PREFIX>-<number>`; a project's PREFIX is its `ticket_prefix` in projects.json, else its
 * upper-cased workbench_project (ticketPrefixOf). Checked before anything is read, so a ticket named under the
 * wrong project (VIVI-74 dispatched into overpour) is refused with a reason that names the expected prefix and,
 * when another managed project uses the id's prefix, that project.
 */
export function ticketPrefixRefusal(id: string, project: ProjectConfig, projects: ProjectConfig[]): string | undefined {
  const expected = ticketPrefixOf(project);
  const trimmed = id.trim();
  const dash = trimmed.lastIndexOf('-');
  const prefix = dash > 0 ? trimmed.slice(0, dash).toUpperCase() : '';
  if (prefix === expected && /^\d+$/.test(trimmed.slice(dash + 1))) return undefined;
  if (prefix === '') return `ticket id ${trimmed} has no project prefix; project ${project.name} takes ${expected}-<number> ids`;
  const owner = projects.find((candidate) => ticketPrefixOf(candidate) === prefix);
  const belongs = owner === undefined ? `prefix ${prefix} is not a managed project's (set ticket_prefix in projects.json if ${project.name}'s ids differ)` : `it looks like a ${owner.name} ticket`;
  return `ticket id ${trimmed} does not match project ${project.name}, which takes ${expected}-<number> ids (${belongs})`;
}

function refuseDispatch(deps: LeonToolDeps, project: string, ticket: string, reason: string): string {
  appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', project, ticket, payload: { reason } });
  return `refused: ${reason}`;
}

/** BULLPEN-149: with BULLPEN_USAGE_OVERRIDE on, a tap on an offer or "those" also names the ticket; otherwise only Kevin's typed id does. */
function mayOverride(deps: LeonToolDeps, ticket: string): boolean {
  const origin = deps.turn.current();
  if (deps.usageOverride !== true) return mayOverrideUsage(origin, ticket);
  return mayOverrideUsageFor(deps.db, origin, ticket, (deps.now ?? (() => new Date()))());
}

/**
 * BULLPEN-211: Kevin approves tickets from outside for the normal cycle (src/triage/queue-approval.ts).
 * - add_to_queue records his approval when he typed it in this turn (not a button tap, not a voice transcript).
 * - offer_queue sends him the tickets by title with an "Add to the queue" button; only his tap approves (in code).
 * Either way each approval is of the ticket's text as read now, and the heartbeat then starts it with every brake applied.
 */

const MAX_QUEUE_TICKETS = 40;
const MAX_QUEUE_TITLE_CHARS = 60;
const WHITESPACE = /\s+/g;

export const QUEUE_TICKETS_SHAPE = {
  tickets: z.array(z.string().min(1).max(64)).min(1).max(MAX_QUEUE_TICKETS)
    .describe('Ticket ids from outside (any managed project) to put in the normal queue'),
};

export const ADD_TO_QUEUE_REFUSAL =
  'refused: only a message Kevin typed in this turn approves tickets from outside for the queue (not a button tap, a voice transcript or your own turn); use offer_queue to put them to him with one button';

function shortTitle(title: string): string {
  const flat = title.replace(WHITESPACE, ' ').trim();
  return flat.length <= MAX_QUEUE_TITLE_CHARS ? flat : `${flat.slice(0, MAX_QUEUE_TITLE_CHARS - 1)}…`;
}

/** Each distinct id read from Workbench; one that cannot be read or is not managed is listed with its error. */
async function readTickets(deps: LeonToolDeps, ids: readonly string[]): Promise<{ tickets: WorkbenchTicket[]; failed: string[] }> {
  const unique = [...new Set(ids.map((id) => id.trim().toUpperCase()))];
  const tickets: WorkbenchTicket[] = [];
  const failed: string[] = [];
  for (const id of unique) {
    try {
      tickets.push(await requireManagedTicket(deps, id));
    } catch (error) {
      failed.push(`${id} (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return { tickets, failed };
}

function failedNote(failed: readonly string[]): string {
  return failed.length === 0 ? '' : `; not read, so not approved: ${fenceUntrusted('workbench', failed.join('; '))}`;
}

function plural(count: number): string {
  return `${count} ticket${count === 1 ? '' : 's'}`;
}

function buildQueueTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const addToQueue = defineTool(
    deps,
    'add_to_queue',
    'Record Kevin\'s approval of tickets from outside so the heartbeat starts them in its normal cycle (every brake applies; never dispatch them all by hand). Only when Kevin, in the message he typed now, plainly says to queue or work these tickets. Each approval holds for the ticket as it reads now: if it is edited later, it needs his approval again.',
    QUEUE_TICKETS_SHAPE,
    async (input) => {
      const origin = deps.turn.current();
      if (origin.kind !== 'kevin_telegram' || origin.tapped === true || origin.voice === true) {
        appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', payload: { tool: 'add_to_queue', tickets: input.tickets } });
        return ADD_TO_QUEUE_REFUSAL;
      }
      const { tickets, failed } = await readTickets(deps, input.tickets);
      recordQueueApproval(deps.db, deps.redactor, tickets.map((ticket) => ({ id: ticket.id, fingerprint: ticketFingerprint(ticket) })), 'typed');
      return `approved ${plural(tickets.length)} for the queue: ${tickets.map((ticket) => ticket.id).join(', ') || 'none'}${failedNote(failed)}. The heartbeat starts them at its normal pace.`;
    },
  );

  const offerQueue = defineTool(
    deps,
    'offer_queue',
    'Put tickets from outside to Kevin with one "Add to the queue" button, instead of asking him to type ids. Bullpen writes the list from the ticket titles. His tap approves exactly these tickets as they read now, and the heartbeat then starts them in its normal cycle. Sending the offer approves nothing.',
    QUEUE_TICKETS_SHAPE,
    async (input) => {
      const { tickets, failed } = await readTickets(deps, input.tickets);
      if (tickets.length === 0) return `not sent: no ticket could be read${failedNote(failed)}`;
      const lines = tickets.map((ticket) => `${ticket.id}: ${shortTitle(ticket.title)}`);
      const question = `${plural(tickets.length)} from outside wait${tickets.length === 1 ? 's' : ''} for your approval. Add ${tickets.length === 1 ? 'it' : 'them'} to the queue?\n${lines.join('\n')}`;
      const options = [QUEUE_BUTTON_LABEL, QUEUE_DECLINE_LABEL];
      const queueTickets = tickets.map((ticket) => ({ id: ticket.id, fingerprint: ticketFingerprint(ticket) }));
      const askId = appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'ask', payload: { question, options, queueTickets } });
      const notice: Notice = { kind: 'question', text: question, buttons: askButtons(askId, options), decision: { tickets: tickets.map((ticket) => ticket.id), key: 'add to the queue' } };
      // Offered while Kevin talks to Leon, it goes now; otherwise it waits in his decision queue (BULLPEN-174).
      if (deps.turn.current().kind === 'kevin_telegram') notice.bypassQueue = 'conversation';
      await deps.notify(notice);
      return `offered ${plural(tickets.length)}${failedNote(failed)}; his tap on "${QUEUE_BUTTON_LABEL}" approves them, then the heartbeat starts them. Do not dispatch them yourself.`;
    },
  );
  return [addToQueue, offerQueue];
}

export function buildRunTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const dispatch = defineTool(
    deps,
    'dispatch',
    'Start a coordinator on a ticket. The ticket id must carry the project\'s prefix (overpour takes POUR-n, bullpen BULLPEN-n). The work must trace to a directive; the dispatcher refuses otherwise. A ticket from outside that Kevin has not approved starts only in his own conversation, after he plainly says to work it; when he says to queue such tickets, use add_to_queue (or offer_queue) instead and let the heartbeat start them. A ticket in a protected project (bullpen, workbench, kegclaude) starts only once Kevin approved it in keg-stamper, or in his own conversation; Bullpen asks him by itself, so never remind him.',
    DISPATCH_SHAPE,
    async (input) => {
      const project = resolveProject(deps.projects, input.project);
      const prefixRefusal = ticketPrefixRefusal(input.ticket, project, deps.projects);
      if (prefixRefusal !== undefined) return refuseDispatch(deps, project.name, input.ticket, prefixRefusal);
      const ticket = await requireManagedTicket(deps, input.ticket);
      if (ticket.projectId !== project.workbenchProject) {
        const owner = deps.projects.find((candidate) => candidate.workbenchProject === ticket.projectId);
        return refuseDispatch(deps, project.name, ticket.id, `ticket ${ticket.id} belongs to project ${owner?.name ?? ticket.projectId}, not ${project.name}`);
      }
      const humanRefusal = refuseHumanOnlyTicket(ticket);
      if (humanRefusal !== undefined) return refuseDispatch(deps, project.name, ticket.id, humanRefusal);
      const cutover = await deps.authCutover();
      const selfRefusal = refuseUntrustedSelfTicket(ticket, project.name, deps.projects, deps.selfTrustedCreators, cutover);
      if (selfRefusal !== undefined) return refuseDispatch(deps, project.name, ticket.id, selfRefusal);
      // Autonomous means not started by Kevin: capped, and never on a ticket from outside that he has not approved.
      // BULLPEN-88: a voice message starts ordinary work like a typed one, but never protected work on its own word.
      const origin = deps.turn.current();
      const autonomous = origin.kind !== 'kevin_telegram' || (origin.voice === true && isProtectedProject(project));
      // A transcript is never an approval of a ticket from outside, in any project.
      const unapproved = autonomous || (origin.kind === 'kevin_telegram' && origin.voice === true);
      const externalRefusal = unapproved ? refuseUnapprovedExternalTicket(deps.db, ticket, cutover, deps.selfTrustedCreators) : undefined;
      if (externalRefusal !== undefined) return refuseDispatch(deps, project.name, ticket.id, externalRefusal);
      // BULLPEN-156: a ticket Workbench would refuse to claim; after a failed claim, an unchanged ticket waits (Kevin's own turn may retry).
      const subtickets = (await openSubticketsOf(deps.workbench, project.workbenchProject, [ticket])).get(ticket.id.toUpperCase()) ?? [];
      const claimRefusal = refuseUnclaimableTicket(ticket, subtickets) ?? (autonomous ? refuseRepeatClaimFailure(deps.db, ticket, new Date()) : undefined);
      if (claimRefusal !== undefined) return refuseDispatch(deps, project.name, ticket.id, claimRefusal);
      // In every turn, Kevin's included: lifting a hold is /release or release_hold, never a dispatch.
      const holdRefusal = refuseHeldTicket(deps.db, ticket.id, new Date());
      if (holdRefusal !== undefined) return refuseDispatch(deps, project.name, ticket.id, holdRefusal);
      const resolution = resolveDispatchDirective(deps.db, ticket, input.directive_id);
      // With no directive at all the supervisor's guard gives the refusal (and logs it), as before.
      if (!resolution.ok && resolution.reason !== NO_DIRECTIVE_REASON) return refuseDispatch(deps, project.name, ticket.id, resolution.reason);
      const directiveId = resolution.ok ? resolution.directiveId : undefined;
      // It is logged and capped, but never changes the pacer's verdict.
      if (autonomous && isAutoDispatchCapped(deps.db, ticket.id, new Date(), ticket.version)) return refuseDispatch(deps, project.name, ticket.id, AUTO_CAP_REASON);
      // BULLPEN-74: outside Kevin's own turn, a protected project's ticket needs his keg-stamper approval of its current text.
      const needsApproval = autonomous && isProtectedProject(project);
      if (needsApproval && (await deps.ticketStarts.status(ticket)) !== 'approved') return refuseDispatch(deps, project.name, ticket.id, START_UNAPPROVED_REASON);
      const approved = needsApproval ? { approvedFingerprint: ticketFingerprint(ticket) } : {};
      const override = input.override_usage === true;
      if (override && !mayOverride(deps, ticket.id)) return refuseDispatch(deps, project.name, ticket.id, OVERRIDE_REFUSAL);
      const usageOverride = override ? { usageOverride: true } : {};
      // Read before the supervisor logs this dispatch, which would make the hold look already reported.
      const holdNote = priorHoldNote(deps, ticket.id);
      const result = await deps.supervisor.dispatch({ project: project.name, ticket: ticket.id, directiveId, priority: ticket.priority, autonomous, ...approved, ...usageOverride });
      if (!result.ok) return `refused: ${result.reason}`;
      await announceRuleFired(deps, project.name, ticket, result.directiveId);
      return `dispatched: run ${result.runId ?? '(unknown)'} on ${ticket.id} under directive ${result.directiveId}${holdNote}`;
    },
  );

  const messageCoordinator = defineTool(
    deps,
    'message_coordinator',
    'Send a note to a running coordinator (delivered with its next attempt, labelled as from Leon, not Kevin).',
    MESSAGE_COORDINATOR_SHAPE,
    async (input) => {
      await deps.supervisor.message(input.run_id, input.text);
      return `sent to run ${input.run_id}`;
    },
  );

  const stopCoordinator = defineTool(
    deps,
    'stop_coordinator',
    'Stop a running coordinator; the ticket is blocked with the reason and stays stopped until someone moves it back to Ready.',
    STOP_COORDINATOR_SHAPE,
    async (input) => {
      await deps.supervisor.stop(input.run_id, input.reason);
      return `stopped run ${input.run_id}`;
    },
  );

  const listRuns = defineTool(
    deps,
    'list_runs',
    'List coordinators running right now (runId, project, ticket, directiveId, status, startedAt). Ended runs are not listed here: use recent_runs for them.',
    LIST_RUNS_SHAPE,
    async () => JSON.stringify(deps.supervisor.activeRuns()),
  );

  const recentRuns = defineTool(
    deps,
    'recent_runs',
    'List ended coordinator runs, newest first (runId, project, ticket, directive, status, outcome, startedAt, endedAt, the blocked/error reason when there is one, and `plain`, the plain what-and-why that run recorded for its ticket: use it to name the work to Kevin).',
    RECENT_RUNS_SHAPE,
    async (input) => {
      const project = input.project === undefined ? undefined : resolveProject(deps.projects, input.project).name;
      const query = project === undefined ? { limit: input.limit } : { project, limit: input.limit };
      const runs = listRecentRuns(deps.db, query).map((run) => {
        const summary = ticketSummary(deps.db, run.ticket, run.runId);
        return summary === undefined ? run : { ...run, plain: summaryPhrase(summary) };
      });
      // Reasons and plain summaries are coordinator text or error messages: fenced.
      return fenceUntrusted('coordinator', JSON.stringify(runs));
    },
  );

  return [dispatch, messageCoordinator, stopCoordinator, listRuns, recentRuns, ...buildQueueTools(deps)];
}
