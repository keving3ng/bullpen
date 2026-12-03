import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from '../clients/workbench.js';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { Notifier } from '../messaging/notifier.js';
import type { TriageTap } from '../messaging/triage-buttons.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { storedBlockedQuestion } from './events.js';
import type { BlockedQuestion } from './events.js';
import { CANCEL_IT_OPTION, WORK_IT_OPTION } from './provenance.js';

/**
 * Kevin's tap on a Tess question (a code-built `triage:<eventId>:<index>` button; Telegram's owner gate has
 * already checked it is Kevin). Handled in code, never by Leon, and resolved against the stored `triage`
 * event. These are Kevin-authority writes, made with the triage Workbench client:
 * - the provenance question: "Work it" moves the ticket to Ready, "Cancel it" cancels it;
 * - any other question: Kevin's choice is posted as a comment and the ticket goes back to backlog, so Tess
 *   re-triages it with the answer in front of her.
 * Kevin's answer is bound to the ticket version triage blocked: if the ticket changed since (or the version is
 * unknown), the tap is refused, a comment says so and the ticket goes back to backlog for a fresh first pass.
 * A tap on an unknown, already answered or superseded question is ignored (undefined).
 */

const KEVIN_ACTOR = 'kevin';
const TAP_ACTOR = 'triage';
const BLOCKED_STATUS = 'blocked';
const VIA_TAP = '(via Telegram, on Kevin\'s tap)';

export type TapWorkbench = Pick<WorkbenchClient, 'getTicket' | 'updateTicket' | 'comment'>;

export interface TriageTapDeps {
  db: DatabaseSync;
  redactor: Redactor;
  workbench: TapWorkbench;
}

type TapResult = 'ready' | 'cancelled' | 'backlog' | 'refused';

interface Answer {
  question: BlockedQuestion;
  option: string;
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
  return { question, option, eventId: tap.eventId };
}

function choiceComment(answer: Answer): string {
  return `Kevin chose: ${answer.option} ${VIA_TAP}. Question: ${answer.question.question}`;
}

/** Every write of an applied answer names `boundVersion`: the version triage blocked, checked equal to the current one. */
async function workIt(deps: TriageTapDeps, ticket: WorkbenchTicket, answer: Answer, boundVersion: number): Promise<TapResult> {
  await deps.workbench.updateTicket(ticket.id, boundVersion, { status: 'ready', blocker: null });
  await deps.workbench.comment(ticket.id, choiceComment(answer));
  return 'ready';
}

async function cancelIt(deps: TriageTapDeps, ticket: WorkbenchTicket, answer: Answer, boundVersion: number): Promise<TapResult> {
  const cancellation = { resolution: 'cancelled', reason: `Kevin chose: ${CANCEL_IT_OPTION} ${VIA_TAP}` };
  await deps.workbench.updateTicket(ticket.id, boundVersion, { status: 'cancelled', cancellation });
  await deps.workbench.comment(ticket.id, choiceComment(answer));
  return 'cancelled';
}

/** The answer goes on the ticket first, then the ticket goes back to backlog for Tess. */
async function answerAndRetriage(deps: TriageTapDeps, ticket: WorkbenchTicket, answer: Answer, boundVersion: number): Promise<TapResult> {
  await deps.workbench.comment(ticket.id, choiceComment(answer));
  await deps.workbench.updateTicket(ticket.id, boundVersion, { status: 'backlog', blocker: null });
  return 'backlog';
}

/** The ticket changed after triage asked: the answer is not applied and the ticket is triaged afresh. */
async function refuseChanged(deps: TriageTapDeps, ticket: WorkbenchTicket, answer: Answer): Promise<TapResult> {
  const asked = answer.question.version === undefined ? 'unknown' : String(answer.question.version);
  const body = `Triage (Tess): Kevin's tap "${answer.option}" was not applied: the ticket changed after triage asked (version ${asked}, now ${ticket.version}). Back to backlog for a fresh first pass.`;
  await deps.workbench.comment(ticket.id, body);
  await deps.workbench.updateTicket(ticket.id, ticket.version, { status: 'backlog', blocker: null });
  return 'refused';
}

function applyAnswer(deps: TriageTapDeps, ticket: WorkbenchTicket, answer: Answer): Promise<TapResult> {
  const boundVersion = answer.question.version;
  if (boundVersion === undefined || boundVersion !== ticket.version) return refuseChanged(deps, ticket, answer);
  if (answer.question.provenance && answer.option === WORK_IT_OPTION) return workIt(deps, ticket, answer, boundVersion);
  if (answer.question.provenance && answer.option === CANCEL_IT_OPTION) return cancelIt(deps, ticket, answer, boundVersion);
  return answerAndRetriage(deps, ticket, answer, boundVersion);
}

const RESULT_TEXT: Record<TapResult, string> = {
  ready: 'Moved to Ready.',
  cancelled: 'Cancelled.',
  backlog: 'Answer posted; Tess will triage it again.',
  refused: 'Not applied: the ticket changed after Tess asked, so it goes back to triage.',
};

async function applyToBlockedTicket(deps: TriageTapDeps, answer: Answer): Promise<string> {
  const ticket = await deps.workbench.getTicket(answer.question.ticket);
  if (ticket.status !== BLOCKED_STATUS) return `${ticket.id} is no longer blocked, so your answer changed nothing.`;
  const result = await applyAnswer(deps, ticket, answer);
  appendEvent(deps.db, deps.redactor, {
    actor: KEVIN_ACTOR,
    kind: 'triage_answer',
    ticket: ticket.id,
    payload: { triageEventId: answer.eventId, ticket: ticket.id, question: answer.question.question, option: answer.option, result },
  });
  return `${ticket.id}: ${answer.option}. ${RESULT_TEXT[result]}`;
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
