import { askButtons } from '../messaging/ask-buttons.js';
import { withdrawQuestion } from '../messaging/decision-queue.js';
import type { Notice, NotifyResult } from '../messaging/notifier.js';
import { recordWithdrawnButton } from '../messaging/withdrawn-buttons.js';
import { errorMessage } from '../errors.js';
import { ADD_TO_QUEUE_OPTION, START_NOW_OPTION } from '../outside-answers.js';
import { appendEvent } from '../store/events.js';
import { LEON_ACTOR } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';
import { ticketIds } from './kevin-words.js';
import { askNoticeRef } from './ticket-decisions.js';
import type { TurnOrigin } from './turn-context.js';
import { LEAVE_IT_OPTION, standingAsk } from './word-reply.js';
import type { KevinWord, StandingAsk, WordAction, WordAsk } from './word-reply.js';

export interface WordRequest {
  action: WordAction;
  subject: string;
  label: string;
  call: string;
  ticket?: string;
  detail?: string;
}

function heSaidNo(origin: TurnOrigin): boolean {
  if (origin.kind !== 'kevin_telegram' || origin.tapped !== true) return false;
  return origin.answered?.no === true || origin.answered?.declined === true;
}

function mayAsk(origin: TurnOrigin, action: WordAction): boolean {
  if (heSaidNo(origin)) return false;
  if (origin.kind === 'kevin_telegram') return true;
  return action === 'close_done' || action === 'close_cancelled';
}

function kevinRaises(origin: TurnOrigin, ticket: string | undefined): boolean {
  if (origin.kind !== 'kevin_telegram' || ticket === undefined) return false;
  return origin.answered?.tickets.includes(ticket) === true || ticketIds(origin.text).has(ticket);
}

function alreadyAsked(deps: LeonToolDeps, word: KevinWord, ticket: string | undefined, now: Date): StandingAsk | undefined {
  const same = (ask: WordAsk): boolean => ask.word.action === word.action && (ticket === undefined ? ask.word.subject === word.subject : ask.tickets.includes(ticket));
  const standing = standingAsk(deps.db, now, same);
  if (standing === undefined || standing.isRecent || standing.state === 'on_its_way' || !kevinRaises(deps.turn.current(), ticket)) return standing;
  if (standing.state === 'in_queue') withdrawQuestion(deps.db, askNoticeRef(standing.ask.eventId));
  return undefined;
}

async function send(deps: LeonToolDeps, request: WordRequest, askId: number, options: readonly string[], question: string): Promise<NotifyResult> {
  const tickets = request.ticket === undefined ? [] : [request.ticket];
  const notice: Notice = {
    kind: 'question', text: `Nothing was done yet: I need your go-ahead. Tap, or reply "yes, ${request.label.charAt(0).toLowerCase()}${request.label.slice(1)}".\n${question}`, ref: askNoticeRef(askId), buttons: askButtons(askId, options),
    decision: { tickets, key: `go-ahead ${request.action} ${request.subject}` },
  };
  if (deps.turn.current().kind === 'kevin_telegram') notice.bypassQueue = 'conversation';
  return deps.notify(notice);
}

function standingText(state: StandingAsk['state'], label: string): string {
  if (state === 'left') return `Kevin was asked and tapped "${LEAVE_IT_OPTION}": leave it, and do not ask him again`;
  if (state === 'shown') return `Kevin has a "${label}" button; do not ask him again, and wait for his tap or reply`;
  return `a "${label}" button is on its way to Kevin and he has not seen it yet; do not ask him again, and wait for his tap or reply`;
}

async function sendOutcome(deps: LeonToolDeps, askId: number, label: string, sending: Promise<NotifyResult>): Promise<string> {
  let result: NotifyResult | 'failed';
  try {
    result = await sending;
  } catch (error) {
    result = 'failed';
    appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'error', payload: { stage: 'word_ask', askEventId: askId, message: errorMessage(error) } });
  }
  if (result === 'sent') return standingText('shown', label);
  if (result === 'queued' || result === 'waiting') return standingText('on_its_way', label);
  recordWithdrawnButton(deps.db, deps.redactor, `${askNoticeRef(askId)}:0`);
  if (result === 'deduped') return `The "${label}" button was not sent: Kevin has another question about this open on his screen; wait for his answer to that`;
  return `The "${label}" button did not reach Kevin (${result}), so he has not been asked; try again later`;
}

async function ask(deps: LeonToolDeps, request: WordRequest, why: string, start?: { option: string; fingerprint: string }): Promise<string> {
  if (!mayAsk(deps.turn.current(), request.action)) return `refused: ${why}`;
  const word = { action: request.action, subject: request.subject };
  const standing = alreadyAsked(deps, word, request.ticket?.toUpperCase(), deps.now?.() ?? new Date());
  if (standing !== undefined) return `refused: ${why}. ${standingText(standing.state, standing.ask.label)}`;
  const question = request.detail === undefined ? `${request.label}?` : `${request.label}?\n${request.detail}`;
  const tickets = request.ticket === undefined ? [] : [request.ticket.toUpperCase()];
  const options = [start?.option ?? request.label, LEAVE_IT_OPTION];
  const bound = start === undefined ? { call: request.call } : { startTicket: tickets[0], startFingerprint: start.fingerprint };
  const askId = appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: start === undefined ? 'ask' : 'start_offer', payload: { question, options, tickets, word, label: request.label, ...bound } });
  const outcome = await sendOutcome(deps, askId, request.label, send(deps, request, askId, [request.label, LEAVE_IT_OPTION], question));
  return `refused: ${why}. ${outcome}`;
}

export async function askForWord(deps: LeonToolDeps, request: WordRequest, why: string): Promise<string> {
  return ask(deps, request, why);
}

export async function askToStart(deps: LeonToolDeps, ticket: { id: string; fingerprint: string }, action: 'start' | 'queue', why: string): Promise<string> {
  const id = ticket.id.toUpperCase();
  const [option, label] = action === 'start' ? [START_NOW_OPTION, `Start ${id}`] : [ADD_TO_QUEUE_OPTION, `Queue ${id}`];
  return ask(deps, { action, subject: id, label, call: '', ticket: id }, why, { option, fingerprint: ticket.fingerprint });
}

export function answeredWord(origin: TurnOrigin, action: WordAction): string | undefined {
  if (origin.kind !== 'kevin_telegram' || origin.tapped !== true || origin.answered?.old === true) return undefined;
  const word = origin.answered?.word;
  return word?.action === action ? word.subject : undefined;
}

export function confirmedByButton(origin: TurnOrigin, action: WordAction, subject: string): boolean {
  return answeredWord(origin, action)?.toUpperCase() === subject.toUpperCase();
}
