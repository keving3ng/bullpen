import type { KevinDecisionRecorder } from '../kevin-decision-record.js';
import type { DatabaseSync } from 'node:sqlite';
import { NEXT_AGENT_NOTE } from '../clients/comment-parts.js';
import { WorkbenchError } from '../clients/workbench.js';
import { isWithdrawnButton } from '../messaging/withdrawn-buttons.js';
import type { TicketState, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { Notifier } from '../messaging/notifier.js';
import type { TriageTap } from '../messaging/triage-buttons.js';
import { appendEvent } from '../store/events.js';
import { kevinSaid, whenOnKevinsList, withdrawnBecause } from '../off-kevin-list.js';
import type { Redactor } from '../store/redact.js';
import type { OffKevinList } from '../off-kevin-list.js';
import { isVersionConflict } from './apply.js';
import { modelAtApproval, ticketFingerprint } from './approval.js';
import { storedBlockedQuestion } from './events.js';
import type { BlockedQuestion } from './events.js';
import { ADD_TO_QUEUE_OPTION, NOT_NOW_OPTION, START_NOW_OPTION } from '../outside-answers.js';
import { CANCEL_IT_OPTION, WORK_IT_OPTION } from './provenance.js';

const KEVIN_ACTOR = 'kevin';
const TAP_ACTOR = 'triage';
const BLOCKED_STATUS = 'blocked';
const USER_INPUT_CAUSE = 'user_input';
const VIA_TAP = '(via Telegram, on Kevin\'s tap)';
const VIA_TYPED_YES = '(via Telegram, Kevin typed yes)';

export type TapWorkbench = Pick<WorkbenchClient, 'getTicketState' | 'updateTicket' | 'comment'>;

export interface TriageTapDeps {
  db: DatabaseSync;
  redactor: Redactor;
  workbench: TapWorkbench;
  startNow?: (ticket: { id: string; projectId: string }) => Promise<string>;
  recordKevinDecision?: KevinDecisionRecorder;
}

type TapResult = 'ready' | 'cancelled' | 'needs_spec' | 'not_now' | 'refused' | 'requeued';

interface Answer {
  question: BlockedQuestion;
  option: string;
  words: string;
  optionIndex: number;
  eventId: number;
  via: string;
  said: OffKevinList | undefined;
}

function isAnswered(db: DatabaseSync, eventId: number): boolean {
  const row = db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'triage_answer' AND json_extract(payload, '$.triageEventId') = ? AND json_extract(payload, '$.result') NOT IN ('not_now', 'refused')").get(eventId);
  return row !== undefined;
}

export function saidNotNow(db: DatabaseSync, eventId: number): boolean {
  const row = db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'triage_answer' AND json_extract(payload, '$.triageEventId') = ? AND json_extract(payload, '$.result') = 'not_now'").get(eventId);
  return row !== undefined;
}

function isSuperseded(db: DatabaseSync, eventId: number, ticket: string): boolean {
  const row = db.prepare("SELECT MAX(id) AS id FROM events WHERE kind = 'triage' AND ticket = ?").get(ticket);
  return Number(row?.['id'] ?? 0) !== eventId;
}

export function isOpenTriageQuestion(db: DatabaseSync, question: Pick<BlockedQuestion, 'eventId' | 'ticket'>): boolean {
  return !isWithdrawnButton(db, `triage:${question.eventId}:0`) && !isAnswered(db, question.eventId) && !isSuperseded(db, question.eventId, question.ticket);
}

function answerOf({ db, redactor }: TriageTapDeps, tap: TriageTap, via: string): Answer | undefined {
  const question = storedBlockedQuestion(db, tap.eventId);
  const option = question?.options[tap.optionIndex];
  if (question === undefined || option === undefined) return undefined;
  if (!isOpenTriageQuestion(db, question)) return undefined;
  if (option === NOT_NOW_OPTION && saidNotNow(db, tap.eventId)) return undefined;
  const words = tap.typed ?? option;
  const said = tap.messageId === undefined ? undefined : kevinSaid(redactor, tap.messageId, words);
  return { question, option, words, optionIndex: tap.optionIndex, eventId: tap.eventId, via, said };
}

function choiceComment(answer: Answer): string {
  return `Kevin chose: ${answer.option} ${answer.via}. Question: ${answer.question.question}`;
}

interface TapOutcome {
  result: TapResult;
  updated: WorkbenchTicket | undefined;
  unrecorded?: string | undefined;
}

async function patchThenComment(deps: TriageTapDeps, state: TicketState, answer: Answer, write: AnswerWrite): Promise<TapOutcome> {
  const updated = write.patch === undefined ? undefined : await deps.workbench.updateTicket(state.ticket.id, write.boundVersion, { ...write.patch, ...whenOnKevinsList(state, answer.said) });
  const outcome = answer.words === answer.option ? answer.option : `${answer.option} (he typed "${answer.words}")`;
  const unrecorded = await deps.recordKevinDecision?.(state.ticket.id, answer.question.question, outcome, write.result === 'cancelled');
  await deps.workbench.comment(state.ticket.id, choiceComment(answer), NEXT_AGENT_NOTE);
  return { result: write.result, updated, unrecorded };
}

interface AnswerWrite {
  boundVersion: number;
  patch: Record<string, unknown> | undefined;
  result: TapResult;
}

const QUEUE_OPTIONS: readonly string[] = [ADD_TO_QUEUE_OPTION, START_NOW_OPTION, WORK_IT_OPTION];

function answerWrite(answer: Answer, boundVersion: number): AnswerWrite {
  if (answer.question.provenance && answer.option === NOT_NOW_OPTION) return { boundVersion, patch: undefined, result: 'not_now' };
  if (answer.question.provenance && QUEUE_OPTIONS.includes(answer.option)) {
    return { boundVersion, patch: { status: 'ready', blocker: null }, result: 'ready' };
  }
  if (answer.question.provenance && answer.option === CANCEL_IT_OPTION) {
    const cancellation = { resolution: 'cancelled', reason: `Kevin chose: ${CANCEL_IT_OPTION} ${answer.via}` };
    return { boundVersion, patch: { status: 'cancelled', cancellation }, result: 'cancelled' };
  }
  return { boundVersion, patch: { status: 'needs_spec', blocker: null }, result: 'needs_spec' };
}

async function refuseStale(deps: TriageTapDeps, state: TicketState, answer: Answer): Promise<TapOutcome> {
  const asked = answer.question.version === undefined ? 'unknown' : String(answer.question.version);
  const body = `Triage (Tess): Kevin's tap "${answer.option}" was not applied: the ticket changed after triage asked `
    + `(version ${asked}, now ${state.ticket.version}) or is blocked on something else now. The ticket was left as it is.`;
  await deps.workbench.comment(state.ticket.id, body, NEXT_AGENT_NOTE);
  return { result: 'refused', updated: undefined };
}

const CHANGED_SINCE_ASKED = 'The ticket changed after Tess asked, so the question no longer stands; triage looks at it again.';

async function requeueChanged(deps: TriageTapDeps, state: TicketState, answer: Answer): Promise<TapOutcome> {
  const { id, version } = state.ticket;
  const lifted = whenOnKevinsList(state, withdrawnBecause(deps.redactor, CHANGED_SINCE_ASKED));
  await deps.workbench.updateTicket(id, version, { status: 'needs_spec', blocker: null, ...lifted });
  const body = `Triage (Tess): Kevin's tap "${answer.option}" was not applied: the ticket changed after triage asked `
    + `(version ${answer.question.version}, now ${version}). The ticket went back to triage, which looks at it again.`;
  await deps.workbench.comment(id, body, NEXT_AGENT_NOTE);
  return { result: 'requeued', updated: undefined };
}

function isBlockedOnQuestion(state: TicketState, answer: Answer): boolean {
  return state.blocker?.cause === USER_INPUT_CAUSE && state.blocker.reason === answer.question.question;
}

function applyAnswer(deps: TriageTapDeps, state: TicketState, answer: Answer): Promise<TapOutcome> {
  const boundVersion = answer.question.version;
  if (boundVersion === undefined || !isBlockedOnQuestion(state, answer)) return refuseStale(deps, state, answer);
  if (boundVersion !== state.ticket.version) return requeueChanged(deps, state, answer);
  return patchThenComment(deps, state, answer, answerWrite(answer, boundVersion));
}

const RESULT_TEXT: Record<TapResult, string> = {
  ready: 'Moved to Ready: the heartbeat starts it in its normal cycle.',
  not_now: 'Left as it is: it stays blocked.',
  cancelled: 'Cancelled.',
  needs_spec: 'Answer recorded; Tess will triage it again.',
  refused: 'Not applied: the ticket changed after Tess asked. It was left as it is.',
  requeued: 'Not applied: the ticket changed after Tess asked. Tess will triage it again.',
};

function recordAnswer(deps: TriageTapDeps, ticketId: string, answer: Answer, outcome: TapOutcome): void {
  appendEvent(deps.db, deps.redactor, {
    actor: KEVIN_ACTOR,
    kind: 'triage_answer',
    ticket: ticketId,
    payload: {
      triageEventId: answer.eventId, ticket: ticketId, question: answer.question.question, option: answer.option,
      optionIndex: answer.optionIndex, result: outcome.result, version: outcome.updated?.version ?? null,
      fingerprint: outcome.updated === undefined ? null : ticketFingerprint(outcome.updated),
      model: outcome.updated === undefined ? null : modelAtApproval(outcome.updated),
    },
  });
}

interface TapReply {
  text: string;
  startNow?: { id: string; projectId: string };
}

const STARTING_TEXT = 'Moved to Ready and approved; starting it now (every usual limit still applies).';

async function applyToBlockedTicket(deps: TriageTapDeps, answer: Answer): Promise<TapReply> {
  const state = await deps.workbench.getTicketState(answer.question.ticket);
  if (state.ticket.status !== BLOCKED_STATUS) return { text: `${state.ticket.id} is no longer blocked, so your answer changed nothing.` };
  const outcome = await applyAnswer(deps, state, answer);
  recordAnswer(deps, state.ticket.id, answer, outcome);
  const warning = outcome.unrecorded === undefined ? '' : ` ${outcome.unrecorded}`;
  if (outcome.result === 'ready' && answer.option === START_NOW_OPTION && deps.startNow !== undefined) return { text: `${state.ticket.id}: ${answer.option}. ${STARTING_TEXT}${warning}`, startNow: { id: state.ticket.id, projectId: state.ticket.projectId } };
  return { text: `${state.ticket.id}: ${answer.option}. ${RESULT_TEXT[outcome.result]}${warning}` };
}

async function applyOrReread(deps: TriageTapDeps, answer: Answer): Promise<TapReply> {
  try {
    return await applyToBlockedTicket(deps, answer);
  } catch (error) {
    if (!(error instanceof WorkbenchError) || !isVersionConflict(error)) throw error;
    return applyToBlockedTicket(deps, answer);
  }
}

async function answerTap(deps: TriageTapDeps, tap: TriageTap, via: string = VIA_TAP): Promise<TapReply | undefined> {
  if (isWithdrawnButton(deps.db, `triage:${tap.eventId}:${tap.optionIndex}`)) return undefined;
  const answer = answerOf(deps, tap, via);
  if (answer === undefined) return undefined;
  try {
    return await applyOrReread(deps, answer);
  } catch (error) {
    if (!(error instanceof WorkbenchError)) throw error;
    return { text: `Could not apply your answer for ${answer.question.ticket} (Workbench ${error.status}). Nothing more was changed.` };
  }
}

export async function handleTriageTap(deps: TriageTapDeps, tap: TriageTap): Promise<string | undefined> {
  return (await answerTap(deps, tap))?.text;
}

async function startOrSay(startNow: NonNullable<TriageTapDeps['startNow']>, ticket: { id: string; projectId: string }): Promise<string> {
  try {
    return await startNow(ticket);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `${ticket.id} was not started now (${message}). It stays in the queue for the heartbeat.`;
  }
}

export interface TriageTapHandlerDeps extends TriageTapDeps {
  notifier: Pick<Notifier, 'notify'>;
}

export function createTriageTapHandler(deps: TriageTapHandlerDeps): (tap: TriageTap, typedYes?: boolean) => Promise<void> {
  return async (tap, typedYes) => {
    try {
      const reply = await answerTap(deps, tap, typedYes === true ? VIA_TYPED_YES : VIA_TAP);
      if (reply === undefined) {
        appendEvent(deps.db, deps.redactor, { actor: TAP_ACTOR, kind: 'error', payload: { stage: 'triage_tap', message: 'unknown or stale triage button' } });
        return;
      }
      await deps.notifier.notify({ kind: 'command_reply', text: reply.text });
      if (reply.startNow !== undefined && deps.startNow !== undefined) await deps.notifier.notify({ kind: 'command_reply', text: await startOrSay(deps.startNow, reply.startNow) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendEvent(deps.db, deps.redactor, { actor: TAP_ACTOR, kind: 'error', payload: { stage: 'triage_tap', message } });
    }
  };
}
