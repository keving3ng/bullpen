import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { ticketPrefixOf } from '../config.js';
import type { ProjectConfig } from '../config.js';
import { AUTO_CAP_REASON, isAutoDispatchCapped, isProtectedProject, NO_DIRECTIVE_REASON, READY_QUEUE_DIRECTIVE_ID, openSubticketsOf, refuseSupervisedStart, refuseLabelledTicket, refuseRepeatClaimFailure, refuseUnclaimableTicket, refuseUntrustedSelfTicket, resolveDispatchDirective } from '../dispatch-authority.js';
import { getDirective } from '../directives.js';
import { holdReasonSinceLastDispatch, refuseHeldTicket } from '../holds.js';
import { capabilityRefusal, preflightTicket } from '../triage/preflight.js';
import { ruleFiredNotice } from '../messaging/notice-text.js';
import { summaryPhrase, ticketSummary } from '../store/ticket-summaries.js';
import { appendEvent } from '../store/events.js';
import { listRecentRuns } from '../store/runs.js';
import { START_UNAPPROVED_REASON } from '../ticket-starts.js';
import { isFromOutside, recordOutsideApproval, refuseUnapprovedExternalTicket, ticketFingerprint } from '../triage/approval.js';
import { ADD_TO_QUEUE_OPTION, outsideAnswerRefusal, START_NOW_OPTION } from '../outside-answers.js';
import { answerAllows, answeredOf, answerNames, kevinStartsProtected, tapStarts } from './kevin-words.js';
import { isHoldOption } from './ticket-decisions.js';
import { fenceUntrusted } from '../untrusted.js';
import { mayOverrideUsage, mayOverrideUsageFor, OVERRIDE_REFUSAL } from '../usage/override.js';
import { defineTool, LEON_ACTOR, requireManagedTicket, resolveProject } from './tool-kit.js';
import { isTypedByKevin } from './turn-context.js';
import type { AnsweredQuestion, TurnOrigin } from './turn-context.js';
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

const MAX_QUEUE_TICKETS = 50;

export const ADD_TO_QUEUE_SHAPE = {
  tickets: z.array(z.string().min(1)).min(1).max(MAX_QUEUE_TICKETS)
    .describe('Workbench ids of the Ready tickets from outside that Kevin, in the message you are handling, said to add to the queue'),
};

/** BULLPEN-211: only Kevin's own typed message or button tap approves a ticket from outside; a transcript may be misheard. */
export const ADD_TO_QUEUE_TURN_REFUSAL = 'only Kevin\'s own typed message or button tap in this turn can add tickets from outside to the queue (not a voice message, the heartbeat or a job)';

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
    await deps.notify({ kind: 'rule_fired', message: 'leon.rule_fired', ref: `${directiveId}:${ticket.id}`, text, tickets: [{ id: ticket.id, title: ticket.title }] });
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

const READY_QUEUE_STATUS = 'ready';

/** BULLPEN-422: Kevin's turn that neither taps "Start now" nor types a plain start of exactly this ticket. */
export const KEVIN_START_REASON =
  'a protected project\'s ticket starts in Kevin\'s turn only on his tap on "Start now" or his typed instruction to start exactly this ticket now (for example "start BULLPEN-62"), or after his keg-stamper approval; ask him to type it';

/** BULLPEN-211: one ticket's line in add_to_queue's reply; records Kevin's approval of a Ready ticket from outside as it reads now. */
async function addOneToQueue(deps: LeonToolDeps, id: string, approval: { via: 'typed' | 'tap'; messageId: number }): Promise<string> {
  let ticket: WorkbenchTicket;
  try {
    ticket = await requireManagedTicket(deps, id);
  } catch (error) {
    return `${id}: not added (${error instanceof Error ? error.message : String(error)})`;
  }
  if (ticket.status !== READY_QUEUE_STATUS) return `${ticket.id}: not added (it is ${fenceUntrusted('workbench', ticket.status)}, not Ready)`;
  const humanRefusal = refuseLabelledTicket(ticket);
  if (humanRefusal !== undefined) return `${ticket.id}: not added (${humanRefusal})`;
  if (refuseUnapprovedExternalTicket(deps.db, ticket, await deps.authCutover(), deps.selfTrustedCreators) === undefined) {
    return `${ticket.id}: already in the queue (not from outside, or Kevin already approved it as it reads now)`;
  }
  recordOutsideApproval(deps.db, deps.redactor, ticket, approval);
  return `${ticket.id}: added; the heartbeat starts it in its normal cycle while its text stays as it is now`;
}

export function buildRunTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const addToQueue = defineTool(
    deps,
    'add_to_queue',
    'Record Kevin\'s approval of Ready tickets from outside so the heartbeat starts them in its normal cycle (every brake still applies), instead of dispatching them by hand. Only while handling his own typed message or his tap on "Add to the queue" or "Start now" (after "Start now", dispatch them too). The approval holds for each ticket as it reads now: an edit to its text needs his approval again.',
    ADD_TO_QUEUE_SHAPE,
    async (input) => {
      const origin = deps.turn.current();
      if (!isTypedByKevin(origin) || origin.kind !== 'kevin_telegram') {
        appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', payload: { tool: 'add_to_queue', reason: ADD_TO_QUEUE_TURN_REFUSAL } });
        return `refused: ${ADD_TO_QUEUE_TURN_REFUSAL}`;
      }
      // BULLPEN-198: a tap on "Not now" approves nothing.
      const answerRefusal = outsideAnswerRefusal('add_to_queue', origin.outsideAnswer);
      if (answerRefusal !== undefined) {
        appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', payload: { tool: 'add_to_queue', reason: answerRefusal } });
        return `refused: ${answerRefusal}`;
      }
      const approval = { via: origin.tapped === true ? 'tap' as const : 'typed' as const, messageId: origin.messageId };
      const lines: string[] = [];
      for (const id of new Set(input.tickets.map((ticket) => ticket.trim().toUpperCase()))) {
        // BULLPEN-456: an answer queues only the tickets its question was about, and only when it says so.
        lines.push(answerAllows(origin, 'queue', id) ? await addOneToQueue(deps, id, approval) : refuseUnansweredQueue(deps, origin, id));
      }
      return lines.join('\n');
    },
  );

  const dispatch = defineTool(
    deps,
    'dispatch',
    'Start a coordinator on a ticket. The ticket id must carry the project\'s prefix (overpour takes POUR-n, bullpen BULLPEN-n). The work must trace to a directive; the dispatcher refuses otherwise. A ticket from outside that Kevin has not approved starts only in his own conversation, after he plainly says to start it now (or taps "Start now"); when he says to add such tickets to the queue (or taps "Add to the queue"), use add_to_queue and never dispatch them by hand. A ticket in a protected project (bullpen, workbench, kegclaude) starts only once Kevin approved it in keg-stamper, or in his own conversation; Bullpen asks him by itself, so never remind him.',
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
      const humanRefusal = refuseLabelledTicket(ticket);
      if (humanRefusal !== undefined) return refuseDispatch(deps, project.name, ticket.id, humanRefusal);
      const cutover = await deps.authCutover();
      const selfRefusal = refuseUntrustedSelfTicket(ticket, project.name, deps.projects, deps.selfTrustedCreators, cutover);
      if (selfRefusal !== undefined) return refuseDispatch(deps, project.name, ticket.id, selfRefusal);
      // Autonomous means not started by Kevin: capped, and never on a ticket from outside that he has not approved.
      // BULLPEN-88: a voice message starts ordinary work like a typed one, but never protected work on its own word.
      const origin = deps.turn.current();
      // BULLPEN-198: after Kevin's tap on "Add to the queue" or "Not now", only "Start now" would have let Leon dispatch a
      // ticket from outside by hand. Other tickets are not what the question asked about.
      // BULLPEN-456: an answer about another ticket carries no approval for this one; one that says to wait starts nothing.
      const answered = answeredOf(origin);
      const covered = answerNames(origin, ticket.id);
      const starts = answerAllows(origin, 'start', ticket.id);
      const tapped = origin.kind === 'kevin_telegram' && covered ? origin.outsideAnswer : undefined;
      const answerRefusal = isFromOutside(ticket, cutover, deps.selfTrustedCreators) ? outsideAnswerRefusal('dispatch', tapped) : undefined;
      if (answerRefusal !== undefined) return refuseDispatch(deps, project.name, ticket.id, answerRefusal);
      const autonomous = origin.kind !== 'kevin_telegram' || !starts || (origin.voice === true && isProtectedProject(project));
      const supervised = autonomous ? refuseSupervisedStart(project, ticket) : undefined;
      if (supervised !== undefined) return refuseDispatch(deps, project.name, ticket.id, supervised);
      // A transcript is never an approval of a ticket from outside, in any project.
      // BULLPEN-456: an answer approves a ticket from outside only with "Start now" on a question about it alone.
      const otherTap = answered !== undefined && !(answered.option === START_NOW_OPTION && covered && answered.tickets.length === 1);
      const unapproved = autonomous || otherTap || (origin.kind === 'kevin_telegram' && origin.voice === true);
      const externalRefusal = unapproved ? refuseUnapprovedExternalTicket(deps.db, ticket, cutover, deps.selfTrustedCreators) : undefined;
      if (externalRefusal !== undefined) return refuseDispatch(deps, project.name, ticket.id, externalRefusal);
      // BULLPEN-156: a ticket Workbench would refuse to claim; after a failed claim, an unchanged ticket waits (Kevin's own turn may retry).
      const subtickets = (await openSubticketsOf(deps.workbench, project.workbenchProject, [ticket])).get(ticket.id.toUpperCase()) ?? [];
      const claimRefusal = refuseUnclaimableTicket(ticket, subtickets) ?? (autonomous ? refuseRepeatClaimFailure(deps.db, ticket, new Date()) : undefined);
      if (claimRefusal !== undefined) return refuseDispatch(deps, project.name, ticket.id, claimRefusal);
      // In every turn, Kevin's included: lifting a hold is /release or release_hold, never a dispatch.
      const holdRefusal = refuseHeldTicket(deps.db, ticket.id, new Date());
      if (holdRefusal !== undefined) return refuseDispatch(deps, project.name, ticket.id, holdRefusal);
      // BULLPEN-203: outside Kevin's own turn, a ticket a run cannot do is not started; Kevin's own start goes ahead.
      const capability = autonomous ? capabilityRefusal(preflightTicket(ticket, project, deps.projects, isProtectedProject(project))) : undefined;
      if (capability !== undefined) return refuseDispatch(deps, project.name, ticket.id, capability);
      const resolution = resolveDispatchDirective(deps.db, ticket, input.directive_id);
      // With no directive at all the supervisor's guard gives the refusal (and logs it), as before.
      if (!resolution.ok && resolution.reason !== NO_DIRECTIVE_REASON) return refuseDispatch(deps, project.name, ticket.id, resolution.reason);
      const directiveId = resolution.ok ? resolution.directiveId : undefined;
      // It is logged and capped, but never changes the pacer's verdict.
      if (autonomous && isAutoDispatchCapped(deps.db, ticket.id, new Date(), ticket.version)) return refuseDispatch(deps, project.name, ticket.id, AUTO_CAP_REASON);
      // BULLPEN-74: outside Kevin's own turn, a protected project's ticket needs his keg-stamper approval of its current text.
      // BULLPEN-422: in his turn too, unless he tapped "Start now" or typed an instruction to start exactly this ticket.
      const needsApproval = isProtectedProject(project) && (autonomous || !kevinStartsProtected(origin, ticket.id));
      if (needsApproval && (await deps.ticketStarts.status(ticket)) !== 'approved') {
        // Kevin is told how to type it only when this turn is his and about this ticket.
        const hisOwn = origin.kind === 'kevin_telegram' && covered && origin.voice !== true;
        return refuseDispatch(deps, project.name, ticket.id, hisOwn ? KEVIN_START_REASON : START_UNAPPROVED_REASON);
      }
      // BULLPEN-456: "Not now", "Add to the queue" and other waiting options start nothing, whatever the ticket.
      const waits = covered ? waitingAnswer(answered) : undefined;
      if (waits !== undefined) return refuseDispatch(deps, project.name, ticket.id, waits);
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

  return [dispatch, addToQueue, messageCoordinator, stopCoordinator, listRuns, recentRuns];
}

function waitingAnswer(answered: AnsweredQuestion | undefined): string | undefined {
  // BULLPEN-456: a typed "no" picks no option, and still starts nothing on the ticket it answers.
  if (answered?.declined === true && answered.option === undefined) return `Kevin's answer did not say to start this ticket: leave it until he says so`;
  const option = answered?.option;
  if (option === undefined || !(option === ADD_TO_QUEUE_OPTION || isHoldOption(option))) return undefined;
  return `Kevin answered "${option}": that does not start this ticket now`;
}

function refuseUnansweredQueue(deps: LeonToolDeps, origin: TurnOrigin, ticket: string): string {
  const reason = answerNames(origin, ticket)
    ? `Kevin's answer was not "${ADD_TO_QUEUE_OPTION}" or "${START_NOW_OPTION}": ask him with those options`
    : `Kevin's answer was not about this ticket: ask him to type "queue ${ticket}"`;
  appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', ticket, payload: { tool: 'add_to_queue', reason } });
  return `${ticket}: not added: ${reason}`;
}
