import type { TicketState } from './clients/workbench.js';
import { isHeldByKevin, isKevinsBlocker } from './kevin-hold.js';
import type { TurnOrigin } from './leon/turn-context.js';
import type { Redactor } from './store/redact.js';
import { WAITING_ON_KEVIN_STATUSES } from './workbench-contract.js';

const BLOCKED_STATUS = 'blocked';
const REVIEW_STATUS = 'review';
const KEVIN_STEP_FIELDS: readonly string[] = ['user_action', 'options', 'kind', 'recommendation'];
const MAX_ANSWER_CHARS = 4096;
const MAX_WITHDRAWN_CHARS = 2000;

export type OffKevinList = { answer: { message_id: number; words: string } } | { withdrawn: string };
type TextRedactor = Pick<Redactor, 'redact'>;

function safeText(redactor: TextRedactor, text: string, limit: number): string {
  return Array.from(redactor.redact(text)).slice(0, limit).join('');
}

function isBlockedOnKevin(state: TicketState): boolean {
  if (state.ticket.status !== BLOCKED_STATUS) return false;
  const resolutionOwner = state.blocker?.resolutionOwner?.trim().toLowerCase();
  return isHeldByKevin(state) || isKevinsBlocker({ resolutionOwner });
}

export function kevinSaid(redactor: TextRedactor, messageId: number, words: string): OffKevinList {
  return { answer: { message_id: messageId, words: safeText(redactor, words, MAX_ANSWER_CHARS) } };
}

export function kevinAnswerOf(redactor: TextRedactor, origin: TurnOrigin, tappedOption: string): OffKevinList | undefined {
  if (origin.kind !== 'kevin_telegram' || origin.voice === true || origin.forwarded === true) return undefined;
  return kevinSaid(redactor, origin.messageId, origin.tapped === true ? tappedOption : origin.text);
}

export function withdrawnBecause(redactor: TextRedactor, why: string): OffKevinList {
  return { withdrawn: safeText(redactor, why, MAX_WITHDRAWN_CHARS) };
}

export function offKevinListField(reason: OffKevinList | undefined): { off_kevin_list?: OffKevinList } {
  return reason === undefined ? {} : { off_kevin_list: reason };
}

export function whenOnKevinsList(state: TicketState, reason: OffKevinList | undefined): { off_kevin_list?: OffKevinList } {
  return offKevinListField(isOnKevinsList(state) ? reason : undefined);
}

function isOnKevinsList(state: TicketState): boolean {
  return isBlockedOnKevin(state) || WAITING_ON_KEVIN_STATUSES.includes(state.ticket.status);
}

function mayNameStepForKevin(state: TicketState): boolean {
  const resolution = state.rawBlocker?.['resolution'];
  if (typeof resolution !== 'object' || resolution === null) return true;
  return Object.entries(resolution).some(([name, value]) => {
    const isEmpty = value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
    return KEVIN_STEP_FIELDS.includes(name) && !isEmpty;
  });
}

function mayNeedKevinsAnswer(state: TicketState): boolean {
  if (state.ticket.status === REVIEW_STATUS) return state.asksForReview === true;
  return state.ticket.status === BLOCKED_STATUS && (isHeldByKevin(state) || mayNameStepForKevin(state));
}

export function needsKevinFirst(state: TicketState): boolean {
  return isOnKevinsList(state) && mayNeedKevinsAnswer(state);
}

export function endedWait(redactor: TextRedactor, state: TicketState, why: string): OffKevinList | undefined {
  return isOnKevinsList(state) && !mayNeedKevinsAnswer(state) ? withdrawnBecause(redactor, why) : undefined;
}
