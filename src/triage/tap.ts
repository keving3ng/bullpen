import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from '../clients/workbench.js';
import { isWithdrawnButton } from '../messaging/withdrawn-buttons.js';
import type { TicketState, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { Notifier } from '../messaging/notifier.js';
import type { TriageTap } from '../messaging/triage-buttons.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { ticketFingerprint } from './approval.js';
import { storedBlockedQuestion } from './events.js';
import type { BlockedQuestion } from './events.js';
import { ADD_TO_QUEUE_OPTION, NOT_NOW_OPTION, START_NOW_OPTION } from '../outside-answers.js';
import { CANCEL_IT_OPTION, WORK_IT_OPTION } from './provenance.js';

/**
 * Kevin's tap on a Tess question (a code-built `triage:<eventId>:<index>` button; Telegram's owner gate has
 * already checked it is Kevin). Handled in code, never by Leon, and resolved against the stored `triage`
 * event. These are Kevin-authority writes, made with the triage Workbench client:
 * - the provenance question (BULLPEN-198): "Add to the queue" moves the ticket to Ready, approved for the heartbeat's
 *   normal cycle; "Start now" does the same, then starts it at once in code (createTriageTapHandler's startNow);
 *   "Not now" writes only the comment and leaves the ticket blocked with its buttons live; "Cancel it" cancels it. A tap on an old
 *   "Work it" button counts as "Add to the queue";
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
/** BULLPEN-421: Kevin typed a plain yes to the one start question open (typed-start.ts); it is applied as his "Start now" tap. */
const VIA_TYPED_YES = '(via Telegram, Kevin typed yes)';

export type TapWorkbench = Pick<WorkbenchClient, 'getTicketState' | 'updateTicket' | 'comment'>;

export interface TriageTapDeps {
  db: DatabaseSync;
  redactor: Redactor;
  workbench: TapWorkbench;
  /**
   * BULLPEN-198: starts a ticket Kevin approved with "Start now", in code (start-now.ts), and returns his reply line.
   * Called by createTriageTapHandler after the tap's reply. Absent: the ticket waits for the heartbeat like "Add to the queue".
   */
  startNow?: (ticket: { id: string; projectId: string }) => Promise<string>;
}

type TapResult = 'ready' | 'cancelled' | 'needs_spec' | 'not_now' | 'refused';

interface Answer {
  question: BlockedQuestion;
  option: string;
  optionIndex: number;
  eventId: number;
  via: string;
}

function isAnswered(db: DatabaseSync, eventId: number): boolean {
  // BULLPEN-198: "Not now" leaves the question open, so Kevin can still tap another answer later.
  const row = db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'triage_answer' AND json_extract(payload, '$.triageEventId') = ? AND json_extract(payload, '$.result') != 'not_now'").get(eventId);
  return row !== undefined;
}

export function saidNotNow(db: DatabaseSync, eventId: number): boolean {
  const row = db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'triage_answer' AND json_extract(payload, '$.triageEventId') = ? AND json_extract(payload, '$.result') = 'not_now'").get(eventId);
  return row !== undefined;
}

/** A later triage of the same ticket supersedes this question. */
function isSuperseded(db: DatabaseSync, eventId: number, ticket: string): boolean {
  const row = db.prepare("SELECT MAX(id) AS id FROM events WHERE kind = 'triage' AND ticket = ?").get(ticket);
  return Number(row?.['id'] ?? 0) !== eventId;
}

/** BULLPEN-421: a Tess question Kevin can still answer: not answered (a "Not now" keeps it open) and not superseded. */
export function isOpenTriageQuestion(db: DatabaseSync, question: Pick<BlockedQuestion, 'eventId' | 'ticket'>): boolean {
  return !isWithdrawnButton(db, `triage:${question.eventId}:0`) && !isAnswered(db, question.eventId) && !isSuperseded(db, question.eventId, question.ticket);
}

function answerOf(db: DatabaseSync, tap: TriageTap, via: string): Answer | undefined {
  const question = storedBlockedQuestion(db, tap.eventId);
  const option = question?.options[tap.optionIndex];
  if (question === undefined || option === undefined) return undefined;
  if (!isOpenTriageQuestion(db, question)) return undefined;
  // Reviewer: a repeated "Not now" writes nothing more.
  if (option === NOT_NOW_OPTION && saidNotNow(db, tap.eventId)) return undefined;
  return { question, option, optionIndex: tap.optionIndex, eventId: tap.eventId, via };
}

function choiceComment(answer: Answer): string {
  return `Kevin chose: ${answer.option} ${answer.via}. Question: ${answer.question.question}`;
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
  const updated = write.patch === undefined ? undefined : await deps.workbench.updateTicket(state.ticket.id, write.boundVersion, write.patch);
  await deps.workbench.comment(state.ticket.id, choiceComment(answer));
  return { result: write.result, updated };
}

interface AnswerWrite {
  boundVersion: number;
  /** Undefined: nothing but the comment is written. */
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
  ready: 'Moved to Ready: the heartbeat starts it in its normal cycle.',
  not_now: 'Left as it is: it stays blocked.',
  cancelled: 'Cancelled.',
  needs_spec: 'Answer recorded; Tess will triage it again.',
  refused: 'Not applied: the ticket changed after Tess asked. It was left as it is.',
};

/** The fingerprint binds an "Add to the queue" or "Start now" approval to the ticket's text (approval.ts). */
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

/** Kevin's reply, and the ticket to start now (only an applied "Start now" on the provenance question). */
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
  if (outcome.result === 'ready' && answer.option === START_NOW_OPTION && deps.startNow !== undefined) return { text: `${state.ticket.id}: ${answer.option}. ${STARTING_TEXT}`, startNow: { id: state.ticket.id, projectId: state.ticket.projectId } };
  return { text: `${state.ticket.id}: ${answer.option}. ${RESULT_TEXT[outcome.result]}` };
}

async function answerTap(deps: TriageTapDeps, tap: TriageTap, via: string = VIA_TAP): Promise<TapReply | undefined> {
  // A button on a question the queue clear withdrew does nothing.
  if (isWithdrawnButton(deps.db, `triage:${tap.eventId}:${tap.optionIndex}`)) return undefined;
  const answer = answerOf(deps.db, tap, via);
  if (answer === undefined) return undefined;
  try {
    return await applyToBlockedTicket(deps, answer);
  } catch (error) {
    if (!(error instanceof WorkbenchError)) throw error;
    return { text: `Could not apply your answer for ${answer.question.ticket} (Workbench ${error.status}). Nothing more was changed.` };
  }
}

/** The reply for Kevin, or undefined when the tap names no open question (ignored). */
export async function handleTriageTap(deps: TriageTapDeps, tap: TriageTap): Promise<string | undefined> {
  return (await answerTap(deps, tap))?.text;
}

/** Reviewer: a start that throws still gets Kevin a reply; the ticket is already queued. */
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

/**
 * Handles one tap end to end: Kevin gets the reply as a command reply; an ignored tap is logged. Never throws.
 * BULLPEN-421: `typedYes` marks Kevin's typed yes applied as this tap; only the comment's wording differs.
 */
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
