import type { TicketState } from './clients/workbench.js';
import type { TurnOrigin } from './leon/turn-context.js';
import type { Redactor } from './store/redact.js';

const BLOCKED_STATUS = 'blocked';
const RESULTS_WAIT_STATUS = 'waiting_for_results';
const KEVIN_OWNERS: readonly string[] = ['user', 'shared'];
const MAX_ANSWER_CHARS = 4096;
const MAX_WITHDRAWN_CHARS = 2000;

export type OffKevinList = { answer: { message_id: number; words: string } } | { withdrawn: string };
type TextRedactor = Pick<Redactor, 'redact'>;

function safeText(redactor: TextRedactor, text: string, limit: number): string {
  return Array.from(redactor.redact(text)).slice(0, limit).join('');
}

export function isBlockedOnKevin(state: TicketState): boolean {
  const owner = state.blocker?.resolutionOwner?.trim().toLowerCase() ?? '';
  return state.ticket.status === BLOCKED_STATUS && KEVIN_OWNERS.includes(owner);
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
  const waits = isBlockedOnKevin(state) || state.ticket.status === RESULTS_WAIT_STATUS;
  return offKevinListField(waits ? reason : undefined);
}
