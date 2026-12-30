import { askButtons } from '../messaging/ask-buttons.js';
import type { Notice } from '../messaging/notifier.js';
import { ADD_TO_QUEUE_OPTION, START_NOW_OPTION } from '../outside-answers.js';
import { appendEvent } from '../store/events.js';
import { LEON_ACTOR } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';
import { askNoticeRef } from './ticket-decisions.js';
import type { TurnOrigin } from './turn-context.js';
import { LEAVE_IT_OPTION, openWordAsks, saidLeaveIt, wordAsksToday } from './word-reply.js';
import type { KevinWord, WordAction, WordAsk } from './word-reply.js';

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

function alreadyAsked(deps: LeonToolDeps, word: KevinWord, ticket: string | undefined, now: Date): boolean {
  const same = (ask: WordAsk): boolean => ask.word.action === word.action && (ticket === undefined ? ask.word.subject === word.subject : ask.tickets.includes(ticket));
  return openWordAsks(deps.db, now).some(same) || wordAsksToday(deps.db, now).some((ask) => same(ask) && saidLeaveIt(deps.db, ask.eventId));
}

async function send(deps: LeonToolDeps, request: WordRequest, askId: number, options: readonly string[], question: string): Promise<void> {
  const tickets = request.ticket === undefined ? [] : [request.ticket];
  const notice: Notice = {
    kind: 'question', text: `Nothing was done yet: I need your go-ahead. Tap, or reply "yes, ${request.label.charAt(0).toLowerCase()}${request.label.slice(1)}".\n${question}`, ref: askNoticeRef(askId), buttons: askButtons(askId, options),
    decision: { tickets, key: `go-ahead ${request.action} ${request.subject}` },
  };
  if (deps.turn.current().kind === 'kevin_telegram') notice.bypassQueue = 'conversation';
  await deps.notify(notice);
}

async function ask(deps: LeonToolDeps, request: WordRequest, why: string, start?: { option: string; fingerprint: string }): Promise<string> {
  if (!mayAsk(deps.turn.current(), request.action)) return `refused: ${why}`;
  const word = { action: request.action, subject: request.subject };
  const button = `Kevin has a "${request.label}" button; do not ask him again, and wait for his tap or reply`;
  if (alreadyAsked(deps, word, request.ticket?.toUpperCase(), deps.now?.() ?? new Date())) return `refused: ${why}. ${button}`;
  const question = request.detail === undefined ? `${request.label}?` : `${request.label}?\n${request.detail}`;
  const tickets = request.ticket === undefined ? [] : [request.ticket.toUpperCase()];
  const options = [start?.option ?? request.label, LEAVE_IT_OPTION];
  const bound = start === undefined ? { call: request.call } : { startTicket: tickets[0], startFingerprint: start.fingerprint };
  const askId = appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: start === undefined ? 'ask' : 'start_offer', payload: { question, options, tickets, word, label: request.label, ...bound } });
  await send(deps, request, askId, [request.label, LEAVE_IT_OPTION], question);
  return `refused: ${why}. ${button}`;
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
