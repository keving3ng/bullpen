import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from '../clients/workbench.js';
import type { TicketState, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { Notifier } from '../messaging/notifier.js';
import type { TriageTap } from '../messaging/triage-buttons.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { ticketFingerprint } from './approval.js';
import { storedBlockedQuestion } from './events.js';
import type { BlockedQuestion } from './events.js';
import { CANCEL_IT_OPTION, WORK_IT_OPTION } from './provenance.js';

/**
 * Kevin's tap on a Tess question (a code-built `triage:<eventId>:<index>` button; Telegram's owner gate has
 * already checked it is Kevin). Handled in code, never by Leon, and resolved against the stored `triage`
 * event. These are Kevin-authority writes, made with the triage Workbench client:
 * - the provenance question: "Work it" moves the ticket to Ready, "Cancel it" cancels it;
 * - any other question: the ticket goes back to needs_spec, so Tess re-triages it with Kevin's recorded answer.
 * Each applied answer is one PATCH, then a comment with Kevin's choice.
 * Kevin's answer is bound to the ticket version triage blocked and to Tess's question still being the ticket's
 * blocker (cause user_input, reason the stored question). Otherwise the tap is refused: only a comment is
 * written, the ticket keeps its status and blocker.
 * A tap on an unknown, already answered or superseded question is ignored (undefined).
 */

const KEVIN_ACTOR = 'kevin';
const TAP_ACTOR = 'triage';
const BLOCKED_STATUS = 'blocked';
const USER_INPUT_CAUSE = 'user_input';
const VIA_TAP = '(via Telegram, on Kevin\'s tap)';

export type TapWorkbench = Pick<WorkbenchClient, 'getTicketState' | 'updateTicket' | 'comment'>;

export interface TriageTapDeps {
  db: DatabaseSync;
  redactor: Redactor;
  workbench: TapWorkbench;
}

type TapResult = 'ready' | 'cancelled' | 'needs_spec' | 'refused';

interface Answer {
  question: BlockedQuestion;
  option: string;
  optionIndex: number;
  eventId: number;
}

function isAnswered(db: DatabaseSync, eventId: number): boolean {
  const row = db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'triage_answer' AND json_extract(payload, '$.triageEventId') = ?").get(eventId);
  return row !== undefined;
}

/** A later triage of the same ticket supersedes this question. */
function isSuperseded(db: DatabaseSync, eventId: number, ticket: string): boolean {
  const row = db.prepare("SELECT MAX(id) AS id FROM events WHERE kind = 'triage' AND ticket = ?").get(ticket);
  return Number(row?.['id'] ?? 0) !== eventId;
}

function answerOf(db: DatabaseSync, tap: TriageTap): Answer | undefined {
  const question = storedBlockedQuestion(db, tap.eventId);
  const option = question?.options[tap.optionIndex];
  if (question === undefined || option === undefined) return undefined;
  if (isAnswered(db, tap.eventId) || isSuperseded(db, tap.eventId, question.ticket)) return undefined;
  return { question, option, optionIndex: tap.optionIndex, eventId: tap.eventId };
}

function choiceComment(answer: Answer): string {
  return `Kevin chose: ${answer.option} ${VIA_TAP}. Question: ${answer.question.question}`;
}

/** What an applied tap did, and the ticket as its PATCH left it (undefined when nothing was written). */
interface TapOutcome {
  result: TapResult;
  updated: WorkbenchTicket | undefined;
}

/**
 * Each applied answer is one PATCH under `boundVersion` (the version triage blocked, checked equal to the
 * current one), then the comment.
 */
async function patchThenComment(deps: TriageTapDeps, state: TicketState, answer: Answer, write: AnswerWrite): Promise<TapOutcome> {
  const updated = await deps.workbench.updateTicket(state.ticket.id, write.boundVersion, write.patch);
  await deps.workbench.comment(state.ticket.id, choiceComment(answer));
  return { result: write.result, updated };
}

interface AnswerWrite {
  boundVersion: number;
  patch: Record<string, unknown>;
  result: TapResult;
}

function answerWrite(answer: Answer, boundVersion: number): AnswerWrite {
  if (answer.question.provenance && answer.option === WORK_IT_OPTION) {
    return { boundVersion, patch: { status: 'ready', blocker: null }, result: 'ready' };
  }
  if (answer.question.provenance && answer.option === CANCEL_IT_OPTION) {
    const cancellation = { resolution: 'cancelled', reason: `Kevin chose: ${CANCEL_IT_OPTION} ${VIA_TAP}` };
    return { boundVersion, patch: { status: 'cancelled', cancellation }, result: 'cancelled' };
  }
  // Back to needs_spec: Tess re-triages it with Kevin's recorded answer in front of her.
  return { boundVersion, patch: { status: 'needs_spec', blocker: null }, result: 'needs_spec' };
}

/** The ticket changed, or is blocked for another reason: nothing is written to it but a comment. */
async function refuseStale(deps: TriageTapDeps, state: TicketState, answer: Answer): Promise<TapOutcome> {
  const asked = answer.question.version === undefined ? 'unknown' : String(answer.question.version);
  const body = `Triage (Tess): Kevin's tap "${answer.option}" was not applied: the ticket changed after triage asked `
    + `(version ${asked}, now ${state.ticket.version}) or is blocked on something else now. The ticket was left as it is.`;
  await deps.workbench.comment(state.ticket.id, body);
  return { result: 'refused', updated: undefined };
}

/** Still at the version triage blocked, and still blocked on exactly Tess's question. */
function isStillTessQuestion(state: TicketState, answer: Answer): boolean {
  if (answer.question.version === undefined || answer.question.version !== state.ticket.version) return false;
  return state.blocker?.cause === USER_INPUT_CAUSE && state.blocker.reason === answer.question.question;
}

function applyAnswer(deps: TriageTapDeps, state: TicketState, answer: Answer): Promise<TapOutcome> {
  const boundVersion = answer.question.version;
  if (boundVersion === undefined || !isStillTessQuestion(state, answer)) return refuseStale(deps, state, answer);
  return patchThenComment(deps, state, answer, answerWrite(answer, boundVersion));
}

const RESULT_TEXT: Record<TapResult, string> = {
  ready: 'Moved to Ready.',
  cancelled: 'Cancelled.',
  needs_spec: 'Answer recorded; Tess will triage it again.',
  refused: 'Not applied: the ticket changed after Tess asked. It was left as it is.',
};

/** The fingerprint binds a "Work it" approval to the ticket's text (approval.ts). */
function recordAnswer(deps: TriageTapDeps, ticketId: string, answer: Answer, outcome: TapOutcome): void {
  appendEvent(deps.db, deps.redactor, {
    actor: KEVIN_ACTOR,
    kind: 'triage_answer',
    ticket: ticketId,
    payload: {
      triageEventId: answer.eventId, ticket: ticketId, question: answer.question.question, option: answer.option,
      optionIndex: answer.optionIndex, result: outcome.result, version: outcome.updated?.version ?? null,
      fingerprint: outcome.updated === undefined ? null : ticketFingerprint(outcome.updated),
    },
  });
}

async function applyToBlockedTicket(deps: TriageTapDeps, answer: Answer): Promise<string> {
  const state = await deps.workbench.getTicketState(answer.question.ticket);
  if (state.ticket.status !== BLOCKED_STATUS) return `${state.ticket.id} is no longer blocked, so your answer changed nothing.`;
  const outcome = await applyAnswer(deps, state, answer);
  recordAnswer(deps, state.ticket.id, answer, outcome);
  return `${state.ticket.id}: ${answer.option}. ${RESULT_TEXT[outcome.result]}`;
}

/** The reply for Kevin, or undefined when the tap names no open question (ignored). */
export async function handleTriageTap(deps: TriageTapDeps, tap: TriageTap): Promise<string | undefined> {
  const answer = answerOf(deps.db, tap);
  if (answer === undefined) return undefined;
  try {
    return await applyToBlockedTicket(deps, answer);
  } catch (error) {
    if (!(error instanceof WorkbenchError)) throw error;
    return `Could not apply your answer for ${answer.question.ticket} (Workbench ${error.status}). Nothing more was changed.`;
  }
}

export interface TriageTapHandlerDeps extends TriageTapDeps {
  notifier: Pick<Notifier, 'notify'>;
}

/** Handles one tap end to end: Kevin gets the reply as a command reply; an ignored tap is logged. Never throws. */
export function createTriageTapHandler(deps: TriageTapHandlerDeps): (tap: TriageTap) => Promise<void> {
  return async (tap) => {
    try {
      const reply = await handleTriageTap(deps, tap);
      if (reply === undefined) {
        appendEvent(deps.db, deps.redactor, { actor: TAP_ACTOR, kind: 'error', payload: { stage: 'triage_tap', message: 'unknown or stale triage button' } });
        return;
      }
      await deps.notifier.notify({ kind: 'command_reply', text: reply });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendEvent(deps.db, deps.redactor, { actor: TAP_ACTOR, kind: 'error', payload: { stage: 'triage_tap', message } });
    }
  };
}
