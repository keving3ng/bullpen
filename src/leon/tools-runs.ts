import type { StartOffer } from '../messaging/ask-buttons.js';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { WorkbenchError } from '../clients/workbench.js';
import type { TicketState, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { ticketPrefixOf } from '../config.js';
import type { ProjectConfig } from '../config.js';
import { isBullpenFiled } from '../scheduler/self-start-rule.js';
import { AUTO_CAP_REASON, isAutoDispatchCapped, isProtectedProject, NO_DIRECTIVE_REASON, READY_QUEUE_DIRECTIVE_ID, openSubticketsOf, refuseSupervisedStart, refuseLabelledTicket, refuseRepeatClaimFailure, refuseUnclaimableTicket, refuseUntrustedSelfTicket, resolveDispatchDirective, refuseHeldProject, needsStartApproval } from '../dispatch-authority.js';
import { getDirective } from '../directives.js';
import { holdReasonSinceLastDispatch, refuseHeldTicket } from '../holds.js';
import { capabilityRefusal, preflightTicket } from '../triage/preflight.js';
import { ruleFiredNotice } from '../messaging/notice-text.js';
import { summaryPhrase, ticketSummary } from '../store/ticket-summaries.js';
import { appendEvent } from '../store/events.js';
import { recordRefusal } from '../store/refusals.js';
import { listRecentRuns } from '../store/runs.js';
import { startHeldBy } from '../scheduler/start-hold.js';
import { reofferStart, START_UNAPPROVED_REASON } from '../ticket-starts.js';
import { isUnprovenOutside, recordOutsideApproval, refuseUnapprovedExternalTicket, ticketFingerprint } from '../triage/approval.js';
import { ADD_TO_QUEUE_OPTION, OUTSIDE_START_OPTIONS, outsideAnswerRefusal, START_NOW_OPTION } from '../outside-answers.js';
import { answerAllows, answeredOf, answerNames, isStartInstruction, kevinStartsProtected, leftUnanswered, startCarriesRefusal, tapStarts } from './kevin-words.js';
import { isHoldOption } from './ticket-decisions.js';
import { askToStart } from './word-ask.js';
import { fenceUntrusted } from '../untrusted.js';
import { mayOverrideUsage, mayOverrideUsageFor, OVERRIDE_REFUSAL } from '../usage/override.js';
import { defineTool, LEON_ACTOR, requireManagedTicket, resolveProject } from './tool-kit.js';
import { isTypedByKevin } from './turn-context.js';
import { unaskedTurnSays } from './unasked-wording.js';
import type { AnsweredQuestion, TurnOrigin } from './turn-context.js';
import type { LeonToolDeps } from './tool-kit.js';

const OLD_TAP_REASON = 'that button is older than 30 minutes, so nothing was started or queued';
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

function priorHoldNote(deps: LeonToolDeps, ticket: string): string {
  const reason = holdReasonSinceLastDispatch(deps.db, ticket);
  if (reason === undefined) return '';
  return `\nnote: Kevin earlier held ${ticket} (${fenceUntrusted('leon', reason)}); that hold has expired or was released. Say so plainly in your reply.`;
}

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

function offeredStart(ticket: WorkbenchTicket): { id: string; fingerprint: string } {
  return { id: ticket.id, fingerprint: ticketFingerprint(ticket) };
}

function refuseDispatch(deps: LeonToolDeps, project: string, ticket: string, reason: string): string {
  recordRefusal(deps.db, deps.redactor, deps.now?.() ?? new Date(), { actor: LEON_ACTOR, project, ticket, autonomous: deps.turn.current().kind !== 'kevin_telegram', payload: { reason } });
  return `refused: ${reason}`;
}

async function refuseAndOfferStart(deps: LeonToolDeps, project: string, ticket: WorkbenchTicket, reason: string): Promise<string> {
  const refused = refuseDispatch(deps, project, ticket.id, reason);
  const origin = deps.turn.current();
  const typed = origin.kind === 'kevin_telegram' && origin.tapped !== true && origin.voice !== true;
  return typed ? askToStart(deps, offeredStart(ticket), 'start', reason) : refused;
}

function mayOverride(deps: LeonToolDeps, ticket: string): boolean {
  const origin = deps.turn.current();
  if (deps.usageOverride !== true) return mayOverrideUsage(origin, ticket);
  return mayOverrideUsageFor(deps.db, origin, ticket, (deps.now ?? (() => new Date()))());
}

const READY_QUEUE_STATUS = 'ready';
const NAMED_TICKET = /\b[A-Z][A-Z0-9]*-\d+\b/gi;

export interface StartAskDeps {
  projects: readonly ProjectConfig[];
  workbench: Pick<WorkbenchClient, 'getTicketState'>;
}

export type StartAsk = { ok: true; ticket: string; title: string; fingerprint: string; project: string; question: string } | { ok: false; reason: string };

function offersOnlyStart(options: readonly string[]): boolean {
  return (options.includes(START_NOW_OPTION) || options.includes(ADD_TO_QUEUE_OPTION)) && options.every((option) => OUTSIDE_START_OPTIONS.includes(option));
}

export async function planStartAsk(deps: StartAskDeps, ticketId: string, question: string, options: readonly string[]): Promise<StartAsk | undefined> {
  if (!offersOnlyStart(options)) return undefined;
  let state: TicketState;
  try {
    state = await deps.workbench.getTicketState(ticketId);
  } catch (error) {
    if (!(error instanceof WorkbenchError)) throw error;
    return { ok: false, reason: `not sent: could not read ticket ${ticketId.slice(0, 64)} from Workbench (${error.status})` };
  }
  const project = deps.projects.find((candidate) => candidate.workbenchProject === state.ticket.projectId);
  if (state.ticket.status !== READY_QUEUE_STATUS || project === undefined) return undefined;
  const ticket = state.ticket.id.toUpperCase();
  const named = question.match(NAMED_TICKET) ?? [];
  if (named.some((id) => id.toUpperCase() !== ticket)) return { ok: false, reason: `not sent: a question that starts ${ticket} names no other ticket` };
  const shown = named.length > 0 && question.toUpperCase().startsWith(ticket) ? question : `${ticket}: ${question}`;
  return { ok: true, ticket, title: state.ticket.title, fingerprint: ticketFingerprint(state.ticket), project: project.name, question: shown };
}

const REFUSED_START_REASON = 'Kevin\'s message carries what reads as a refusal with the start, so nothing was started';
const UNBOUND_ANSWER_REASON = 'Kevin\'s answer was on a question that stored no ticket text; Bullpen asked him again with the current text, so wait for his tap';
const CHANGED_SINCE_OFFER_REASON = 'the ticket text changed after Kevin was offered this start; Bullpen asked him again with the current text, so wait for his tap';

export const KEVIN_START_REASON =
  'a protected project\'s ticket starts in Kevin\'s turn only on his tap on "Start now" or his typed instruction to start exactly this ticket now (for example "start BULLPEN-62"), or after his keg-stamper approval; ask him to type it';

function offerFor(origin: TurnOrigin, ticket: string): StartOffer | undefined {
  const offer = answeredOf(origin)?.offer;
  return offer?.ticket === ticket.toUpperCase() ? offer : undefined;
}

async function refuseChangedOffer(deps: LeonToolDeps, origin: TurnOrigin, project: string, ticket: WorkbenchTicket): Promise<string | undefined> {
  const offer = offerFor(origin, ticket.id);
  if (offer === undefined || offer.fingerprint === ticketFingerprint(ticket)) return undefined;
  await reofferStart(deps, project, ticket, answeredOf(origin)?.option);
  return CHANGED_SINCE_OFFER_REASON;
}

async function refuseUnboundQueue(deps: LeonToolDeps, origin: TurnOrigin, ticket: WorkbenchTicket): Promise<string | undefined> {
  const option = answeredOf(origin)?.option;
  if (option !== START_NOW_OPTION && option !== ADD_TO_QUEUE_OPTION) return undefined;
  const project = deps.projects.find((candidate) => candidate.workbenchProject === ticket.projectId);
  if (project === undefined) return UNBOUND_ANSWER_REASON;
  if (offerFor(origin, ticket.id) !== undefined) return refuseChangedOffer(deps, origin, project.name, ticket);
  await reofferStart(deps, project.name, ticket, option);
  return UNBOUND_ANSWER_REASON;
}

async function addOneToQueue(deps: LeonToolDeps, id: string, origin: Extract<TurnOrigin, { kind: 'kevin_telegram' }>): Promise<string> {
  let ticket: WorkbenchTicket;
  try {
    ticket = await requireManagedTicket(deps, id);
  } catch (error) {
    return `${id}: not added (${error instanceof Error ? error.message : String(error)})`;
  }
  if (ticket.status !== READY_QUEUE_STATUS) return `${ticket.id}: not added (it is ${fenceUntrusted('workbench', ticket.status)}, not Ready)`;
  const humanRefusal = refuseLabelledTicket(ticket);
  if (humanRefusal !== undefined) return `${ticket.id}: not added (${humanRefusal})`;
  if (origin.answered?.old === true) return `${ticket.id}: not added (${await askToStart(deps, offeredStart(ticket), 'queue', OLD_TAP_REASON)})`;
  if (refuseUnapprovedExternalTicket(deps.db, ticket, await deps.authCutover(), deps.selfTrustedCreators) === undefined) {
    return `${ticket.id}: already in the queue (not from outside, or Kevin already approved it as it reads now)`;
  }
  const unbound = await refuseUnboundQueue(deps, origin, ticket);
  if (unbound !== undefined) return `${ticket.id}: not added (${unbound})`;
  recordOutsideApproval(deps.db, deps.redactor, ticket, { via: origin.tapped === true ? 'tap' : 'typed', messageId: origin.messageId });
  return `${ticket.id}: added; the heartbeat starts it in its normal cycle while its text stays as it is now`;
}

export function buildRunTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const addToQueue = defineTool(
    deps,
    'add_to_queue',
    { ownerWord: 'queue' },
    'Record Kevin\'s approval of Ready tickets from outside so the heartbeat starts them in its normal cycle (every brake still applies), instead of dispatching them by hand. Only while handling his own typed message that says to queue or start each ticket by its id, or his tap on "Add to the queue" or "Start now" (after "Start now", dispatch them too). The approval holds for each ticket as it reads now: an edit to its text needs his approval again.',
    ADD_TO_QUEUE_SHAPE,
    async (input) => {
      const origin = deps.turn.current();
      if (!isTypedByKevin(origin) || origin.kind !== 'kevin_telegram') {
        appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', payload: { tool: 'add_to_queue', reason: ADD_TO_QUEUE_TURN_REFUSAL } });
        return `refused: ${ADD_TO_QUEUE_TURN_REFUSAL}`;
      }
      const answerRefusal = outsideAnswerRefusal('add_to_queue', origin.outsideAnswer);
      if (answerRefusal !== undefined) {
        appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', payload: { tool: 'add_to_queue', reason: answerRefusal } });
        return `refused: ${answerRefusal}`;
      }
      const lines: string[] = [];
      for (const id of new Set(input.tickets.map((ticket) => ticket.trim().toUpperCase()))) {
        lines.push((answerAllows(origin, 'queue', id) || (origin.answered?.old === true && answerNames(origin, id))) && unaskedTurnSays(origin, { action: 'queue', ticket: id, prefixes: deps.projects.map(ticketPrefixOf) }) ? await addOneToQueue(deps, id, origin) : refuseUnansweredQueue(deps, origin, id));
      }
      return lines.join('\n');
    },
  );

  const dispatch = defineTool(
    deps,
    'dispatch',
    { ownerWord: ['start', 'usage_override'] },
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
      const heldProject = refuseHeldProject(ticket, project);
      if (heldProject !== undefined) return refuseDispatch(deps, project.name, ticket.id, heldProject);
      const cutover = await deps.authCutover();
      const selfRefusal = refuseUntrustedSelfTicket(ticket, project.name, deps.projects, deps.selfTrustedCreators, cutover, isBullpenFiled(deps.db, ticket));
      if (selfRefusal !== undefined) return refuseDispatch(deps, project.name, ticket.id, selfRefusal);
      const origin = deps.turn.current();
      const answered = answeredOf(origin);
      if (answered?.old === true && answerNames(origin, ticket.id)) {
        refuseDispatch(deps, project.name, ticket.id, OLD_TAP_REASON);
        return askToStart(deps, offeredStart(ticket), 'start', OLD_TAP_REASON);
      }
      const covered = answerNames(origin, ticket.id);
      const starts = answerAllows(origin, 'start', ticket.id);
      const tapped = origin.kind === 'kevin_telegram' && covered ? origin.outsideAnswer : undefined;
      const answerRefusal = isUnprovenOutside(deps.db, ticket, cutover, deps.selfTrustedCreators) ? outsideAnswerRefusal('dispatch', tapped) : undefined;
      if (answerRefusal !== undefined) return refuseDispatch(deps, project.name, ticket.id, answerRefusal);
      const autonomous = origin.kind !== 'kevin_telegram' || !starts || (origin.voice === true && isProtectedProject(project));
      const offer = offerFor(origin, ticket.id);
      const changed = await refuseChangedOffer(deps, origin, project.name, ticket);
      if (changed !== undefined) return refuseDispatch(deps, project.name, ticket.id, changed);
      const hisStart = !autonomous && kevinStartsProtected(origin, ticket.id, deps.projects.map(ticketPrefixOf));
      const needsApproval = needsStartApproval(project, ticket) && !hisStart;
      const supervised = autonomous || needsApproval ? refuseSupervisedStart(project, ticket) : undefined;
      if (supervised !== undefined) return refuseDispatch(deps, project.name, ticket.id, supervised);
      const typedStart = origin.kind === 'kevin_telegram' && origin.tapped !== true && isStartInstruction(origin.text, ticket.id, deps.projects.map(ticketPrefixOf));
      const boundStart = answered?.option === START_NOW_OPTION && covered && answered.tickets.length === 1 && (offer !== undefined || typedStart);
      const otherTap = answered !== undefined && !boundStart;
      const unapproved = autonomous || otherTap || !unaskedTurnSays(origin, { action: 'start', ticket: ticket.id, prefixes: deps.projects.map(ticketPrefixOf) }) || (origin.kind === 'kevin_telegram' && origin.voice === true);
      const externalRefusal = unapproved ? refuseUnapprovedExternalTicket(deps.db, ticket, cutover, deps.selfTrustedCreators) : undefined;
      if (externalRefusal !== undefined) {
        const refused = refuseDispatch(deps, project.name, ticket.id, externalRefusal);
        return origin.kind === 'kevin_telegram' && answered === undefined ? askToStart(deps, offeredStart(ticket), 'start', externalRefusal) : refused;
      }
      const subtickets = (await openSubticketsOf(deps.workbench, project.workbenchProject, [ticket])).get(ticket.id.toUpperCase()) ?? [];
      const claimRefusal = refuseUnclaimableTicket(ticket, subtickets) ?? (autonomous ? refuseRepeatClaimFailure(deps.db, ticket, new Date()) : undefined);
      if (claimRefusal !== undefined) return refuseDispatch(deps, project.name, ticket.id, claimRefusal);
      const holdRefusal = refuseHeldTicket(deps.db, ticket.id, new Date());
      if (holdRefusal !== undefined) return refuseDispatch(deps, project.name, ticket.id, holdRefusal);
      const capability = autonomous ? capabilityRefusal(preflightTicket(ticket, project, deps.projects, isProtectedProject(project))) : undefined;
      if (capability !== undefined) return refuseAndOfferStart(deps, project.name, ticket, capability);
      const resolution = resolveDispatchDirective(deps.db, ticket, input.directive_id);
      if (!resolution.ok && resolution.reason !== NO_DIRECTIVE_REASON) return refuseDispatch(deps, project.name, ticket.id, resolution.reason);
      const directiveId = resolution.ok ? resolution.directiveId : undefined;
      if (autonomous && isAutoDispatchCapped(deps.db, ticket.id, new Date(), ticket.version)) return refuseAndOfferStart(deps, project.name, ticket, AUTO_CAP_REASON);
      const startStatus = needsApproval ? await deps.ticketStarts.status(ticket) : 'approved';
      if (startStatus !== 'approved') {
        const hisOwn = origin.kind === 'kevin_telegram' && covered && origin.voice !== true;
        const reason = hisOwn ? KEVIN_START_REASON : `${START_UNAPPROVED_REASON}. ${startHeldBy(deps.db, ticket, startStatus, new Date(), 'a dispatch by Leon does not use the start rule')}`;
        const refused = refuseDispatch(deps, project.name, ticket.id, reason);
        return hisOwn && answered === undefined ? askToStart(deps, offeredStart(ticket), 'start', reason) : refused;
      }
      const waits = leftUnanswered(origin, 'start', ticket.id) ? unansweredRefusal(ticket.id) : covered ? waitingAnswer(answered) : undefined;
      if (waits !== undefined) return refuseDispatch(deps, project.name, ticket.id, waits);
      if (startCarriesRefusal(origin, ticket.id)) {
        refuseDispatch(deps, project.name, ticket.id, REFUSED_START_REASON);
        return askToStart(deps, offeredStart(ticket), 'start', REFUSED_START_REASON);
      }
      const offered = autonomous ? undefined : offer?.fingerprint;
      const bound = offered ?? (needsApproval ? ticketFingerprint(ticket) : undefined);
      const approved = bound === undefined ? {} : { approvedFingerprint: bound };
      const explicit = hisStart ? { kevinStart: true as const } : {};
      const override = input.override_usage === true;
      if (override && !mayOverride(deps, ticket.id)) return refuseDispatch(deps, project.name, ticket.id, OVERRIDE_REFUSAL);
      const usageOverride = override ? { usageOverride: true } : {};
      const holdNote = priorHoldNote(deps, ticket.id);
      const result = await deps.supervisor.dispatch({ project: project.name, ticket: ticket.id, directiveId, priority: ticket.priority, autonomous, ...approved, ...explicit, ...usageOverride });
      if (!result.ok) return `refused: ${result.reason}`;
      await announceRuleFired(deps, project.name, ticket, result.directiveId);
      return `dispatched: run ${result.runId ?? '(unknown)'} on ${ticket.id} under directive ${result.directiveId}${holdNote}`;
    },
  );

  const messageCoordinator = defineTool(
    deps,
    'message_coordinator',
    { ownerWord: 'none' },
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
    { ownerWord: 'none' },
    'Stop a running coordinator; the ticket is blocked with the reason and stays stopped. While handling a message from Kevin it is Kevin\'s hold, which only he lifts; otherwise it is your own block, and you move it back to Ready. Once the coordinator has ended, it still stops a run whose push Bullpen itself makes and has not started; otherwise it is refused as too late.',
    STOP_COORDINATOR_SHAPE,
    async (input) => {
      await deps.supervisor.stop(input.run_id, input.reason, deps.turn.current().kind === 'kevin_telegram');
      return `stopped run ${input.run_id}`;
    },
  );

  const listRuns = defineTool(
    deps,
    'list_runs',
    { ownerWord: 'none' },
    'List coordinators running right now (runId, project, ticket, directiveId, status, server, startedAt; server is the machine it runs on, jonas or beckwith). Ended runs are not listed here: use recent_runs for them.',
    LIST_RUNS_SHAPE,
    async () => JSON.stringify(deps.supervisor.activeRuns()),
  );

  const recentRuns = defineTool(
    deps,
    'recent_runs',
    { ownerWord: 'none' },
    'List ended coordinator runs, newest first (runId, project, ticket, directive, status, outcome, server, startedAt, endedAt, the blocked/error reason when there is one, and `plain`, the plain what-and-why that run recorded for its ticket: use it to name the work to Kevin). server is the machine that ran it: jonas, beckwith, or unknown when it was never recorded; never guess one.',
    RECENT_RUNS_SHAPE,
    async (input) => {
      const project = input.project === undefined ? undefined : resolveProject(deps.projects, input.project).name;
      const query = project === undefined ? { limit: input.limit } : { project, limit: input.limit };
      const runs = listRecentRuns(deps.db, query).map((run) => {
        const summary = ticketSummary(deps.db, run.ticket, run.runId);
        return summary === undefined ? run : { ...run, plain: summaryPhrase(summary) };
      });
      return fenceUntrusted('coordinator', JSON.stringify(runs));
    },
  );

  return [dispatch, addToQueue, messageCoordinator, stopCoordinator, listRuns, recentRuns];
}

function unansweredRefusal(ticket: string): string {
  return `Kevin's message did not say to start ${ticket}: it is forwarded, or did not clearly answer the open question on it. Ask him which he means, or to type "start ${ticket}"`;
}

function waitingAnswer(answered: AnsweredQuestion | undefined): string | undefined {
  const option = answered?.option;
  if (option !== undefined && (option === ADD_TO_QUEUE_OPTION || isHoldOption(option))) return `Kevin answered "${option}": that does not start this ticket now`;
  return answered?.closes !== undefined || answered?.no === true ? `Kevin's answer did not say to start this ticket: leave it until he says so` : undefined;
}

function refuseUnansweredQueue(deps: LeonToolDeps, origin: TurnOrigin, ticket: string): string {
  const unnamed = `ask him to type "queue ${ticket}"`;
  const answered = answerNames(origin, ticket)
    ? `Kevin's answer was not "${ADD_TO_QUEUE_OPTION}" or "${START_NOW_OPTION}": ask him with those options`
    : `Kevin's answer was not about this ticket: ${unnamed}`;
  const reason = answeredOf(origin) === undefined ? `Kevin's message did not say to queue this ticket by its id: ${unnamed}` : answered;
  appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', ticket, payload: { tool: 'add_to_queue', reason } });
  return `${ticket}: not added: ${reason}`;
}
