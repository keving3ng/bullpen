import type { DatabaseSync } from 'node:sqlite';
import { isAnswered } from '../leon/ticket-decisions.js';
import { ADD_TO_QUEUE_OPTION, OUTSIDE_START_OPTIONS, outsideAnswerNote, START_NOW_OPTION } from '../outside-answers.js';
import { isWithdrawnButton } from './withdrawn-buttons.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { fenceUntrusted } from '../untrusted.js';
import type { NoticeButton } from './notifier.js';

const ASK_PREFIX = 'ask';
const TAP_PATTERN = /^ask:(\d+):(\d+)$/;
const APPROVE_PREFIX = 'approve';
const APPROVE_PATTERN = /^approve:(\d+)$/;

export function approveButton(directiveId: number): NoticeButton {
  return { label: `Approve #${directiveId}`, data: `${APPROVE_PREFIX}:${directiveId}` };
}

export function buttonTapText(db: DatabaseSync, data: string): string | undefined {
  const approve = APPROVE_PATTERN.exec(data);
  if (approve !== null) return `/approve ${Number(approve[1])}`;
  return askTapText(db, data);
}

export function parseAskTap(data: string): { eventId: number; optionIndex: number } | undefined {
  const match = TAP_PATTERN.exec(data);
  return match === null ? undefined : { eventId: Number(match[1]), optionIndex: Number(match[2]) };
}

export function askButtons(askEventId: number, options: readonly string[]): NoticeButton[] {
  return options.map((label, index) => ({ label, data: `${ASK_PREFIX}:${askEventId}:${index}` }));
}

export function offerStartButtons(db: DatabaseSync, redactor: Redactor, actor: string, offer: StartOffer, label: string, option: string = START_NOW_OPTION): NoticeButton[] {
  const payload = { question: `${option === START_NOW_OPTION ? `Start ${offer.ticket} now` : `Add ${offer.ticket} to the queue`}?`, options: [option], tickets: [offer.ticket], startTicket: offer.ticket, startFingerprint: offer.fingerprint };
  return askButtons(appendEvent(db, redactor, { actor, kind: 'start_offer', payload }), [label]);
}

export function askOutsideAnswer(db: DatabaseSync, tap: { eventId: number; optionIndex: number }): string | undefined {
  const ask = storedAsk(db, tap.eventId);
  if (ask === undefined) return undefined;
  const offered = ask.startTicket === undefined ? OUTSIDE_START_OPTIONS.every((option) => ask.options.includes(option)) : ask.startFingerprint !== undefined;
  return offered ? ask.options[tap.optionIndex] : undefined;
}

export interface StartOffer {
  ticket: string;
  fingerprint: string;
}

export function askStartOffer(db: DatabaseSync, tap: { eventId: number; optionIndex: number }): StartOffer | undefined {
  const ask = storedAsk(db, tap.eventId);
  const option = ask?.options[tap.optionIndex];
  if (ask?.startTicket === undefined || ask.startFingerprint === undefined || (option !== START_NOW_OPTION && option !== ADD_TO_QUEUE_OPTION)) return undefined;
  return { ticket: ask.startTicket.toUpperCase(), fingerprint: ask.startFingerprint };
}

export function askOptions(db: DatabaseSync, eventId: number): string[] {
  return storedAsk(db, eventId)?.options ?? [];
}

export function askOptionText(db: DatabaseSync, tap: { eventId: number; optionIndex: number }): string | undefined {
  return storedAsk(db, tap.eventId)?.options[tap.optionIndex];
}

export function askRecommendedOption(db: DatabaseSync, eventId: number): string | undefined {
  const row = db.prepare("SELECT json_extract(payload, '$.recommended.option') AS option FROM events WHERE id = ? AND kind = 'ask'").get(eventId);
  return typeof row?.['option'] === 'string' ? row['option'] : undefined;
}

export function askTappedTickets(db: DatabaseSync, tap: { eventId: number }): string[] {
  const row = db.prepare("SELECT ticket, json_extract(payload, '$.ticket') AS payload_ticket FROM events WHERE id = ? AND kind IN ('ask', 'start_offer')").get(tap.eventId);
  if (row === undefined) return [];
  const stored = row['ticket'] ?? row['payload_ticket'];
  if (typeof stored === 'string' && stored !== '') return [stored.toUpperCase()];
  const ask = storedAsk(db, tap.eventId);
  const named = [...(ask?.tickets ?? []), ...(ask?.question.match(/\b[A-Z][A-Z0-9]*-\d+\b/gi) ?? [])];
  return [...new Set(named.map((id) => id.toUpperCase()))];
}

interface StoredAsk {
  question: string;
  options: string[];
  tickets: string[];
  startTicket?: string;
  startFingerprint?: string;
  call?: string;
}

function textField(payload: object, name: string): string | undefined {
  const value = (payload as Record<string, unknown>)[name];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function storedAsk(db: DatabaseSync, eventId: number): StoredAsk | undefined {
  const row = db.prepare("SELECT payload FROM events WHERE id = ? AND kind IN ('ask', 'start_offer')").get(eventId);
  if (row === undefined) return undefined;
  const payload: unknown = JSON.parse(String(row['payload']));
  if (typeof payload !== 'object' || payload === null) return undefined;
  const question = (payload as Record<string, unknown>)['question'];
  const options = (payload as Record<string, unknown>)['options'];
  if (typeof question !== 'string' || !Array.isArray(options)) return undefined;
  const tickets = (payload as Record<string, unknown>)['tickets'];
  const startTicket = textField(payload, 'startTicket');
  const startFingerprint = textField(payload, 'startFingerprint');
  const call = textField(payload, 'call');
  return {
    ...(call === undefined ? {} : { call }),
    question, options: options.map(String), tickets: Array.isArray(tickets) ? tickets.map(String) : [],
    ...(startTicket === undefined ? {} : { startTicket }), ...(startFingerprint === undefined ? {} : { startFingerprint }),
  };
}

export function askTapText(db: DatabaseSync, data: string): string | undefined {
  const match = TAP_PATTERN.exec(data);
  if (match === null || isWithdrawnButton(db, data)) return undefined;
  const ask = storedAsk(db, Number(match[1]));
  const option = ask?.options[Number(match[2])];
  if (ask === undefined || option === undefined) return undefined;
  const detail = JSON.stringify({ question: ask.question, option, ...(ask.tickets.length === 0 ? {} : { tickets: ask.tickets }) });
  const outside = askOutsideAnswer(db, { eventId: Number(match[1]), optionIndex: Number(match[2]) }) === undefined ? undefined : outsideAnswerNote(option);
  const call = Number(match[2]) === 0 && ask.call !== undefined ? `Bullpen (code): he confirmed this. Do it now with ${ask.call}` : undefined;
  const note = outside ?? (call === undefined ? undefined : fenceUntrusted('leon', call));
  return `Kevin tapped option ${Number(match[2]) + 1} of a question you asked him.\n${fenceUntrusted('leon', detail)}${note === undefined ? '' : `\n${note}`}`;
}

const ASK_TAP_COMMAND = 'ask_tap';

export function askTapped(db: DatabaseSync, askEventId: number): boolean {
  const row = db
    .prepare("SELECT kind FROM events WHERE ((kind = 'answer' AND json_extract(payload, '$.command') = ?) OR kind = 'ask_tap_reopened') AND json_extract(payload, '$.askEventId') = ? ORDER BY id DESC LIMIT 1")
    .get(ASK_TAP_COMMAND, askEventId);
  return row?.['kind'] === 'answer';
}

export function reopenAskTap(db: DatabaseSync, redactor: Redactor, askEventId: number): void {
  appendEvent(db, redactor, { actor: 'bullpen', kind: 'ask_tap_reopened', payload: { askEventId } });
}

interface AskTap {
  eventId: number;
  optionIndex: number;
}

export function isRepeatTap(db: DatabaseSync, redactor: Redactor, tap: AskTap): boolean {
  if (!askTapped(db, tap.eventId) && !isAnswered(db, tap.eventId) && !isWithdrawnButton(db, `${ASK_PREFIX}:${tap.eventId}:${tap.optionIndex}`)) return false;
  appendEvent(db, redactor, { actor: 'bullpen', kind: 'warn', payload: { stage: 'ask_tap_repeat', askEventId: tap.eventId, optionIndex: tap.optionIndex } });
  return true;
}

export function markAskTapped(db: DatabaseSync, redactor: Redactor, tap: AskTap): number {
  const option = storedAsk(db, tap.eventId)?.options[tap.optionIndex];
  return appendEvent(db, redactor, { actor: 'kevin', kind: 'answer', payload: { command: ASK_TAP_COMMAND, askEventId: tap.eventId, optionIndex: tap.optionIndex, ...(option === undefined ? {} : { option }) } });
}

export function recordAskTap(db: DatabaseSync, redactor: Redactor, data: string): 'first' | 'repeat' | undefined {
  const tap = parseAskTap(data);
  if (tap === undefined) return undefined;
  if (isRepeatTap(db, redactor, tap)) return 'repeat';
  markAskTapped(db, redactor, tap);
  return 'first';
}
