import type { DatabaseSync } from 'node:sqlite';
import { isAnswered } from '../leon/ticket-decisions.js';
import { OUTSIDE_START_OPTIONS, outsideAnswerNote } from '../outside-answers.js';
import { isWithdrawnButton } from './withdrawn-buttons.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { fenceUntrusted } from '../untrusted.js';
import type { NoticeButton } from './notifier.js';

/**
 * ask_kevin options become inline buttons. Each button's callback_data names the `ask` event and the
 * option's index (`ask:<eventId>:<index>`), so a tap is resolved from Bullpen's own record of the
 * question, never from text Telegram sends back.
 */

const ASK_PREFIX = 'ask';
const TAP_PATTERN = /^ask:(\d+):(\d+)$/;
const APPROVE_PREFIX = 'approve';
const APPROVE_PATTERN = /^approve:(\d+)$/;

/**
 * The Approve button on a standing-rule approval request. Only Bullpen's code builds it (Leon's
 * ask_kevin buttons are always `ask:`), and a tap is accepted only from Kevin, so tapping it is
 * exactly Kevin sending /approve <id>.
 */
export function approveButton(directiveId: number): NoticeButton {
  return { label: `Approve #${directiveId}`, data: `${APPROVE_PREFIX}:${directiveId}` };
}

/** The message a tap stands for: /approve <id> for an Approve button, else the ask answer (askTapText). */
export function buttonTapText(db: DatabaseSync, data: string): string | undefined {
  const approve = APPROVE_PATTERN.exec(data);
  if (approve !== null) return `/approve ${Number(approve[1])}`;
  return askTapText(db, data);
}

/** The ask event and option index an `ask:` button names, or undefined for any other data. */
export function parseAskTap(data: string): { eventId: number; optionIndex: number } | undefined {
  const match = TAP_PATTERN.exec(data);
  return match === null ? undefined : { eventId: Number(match[1]), optionIndex: Number(match[2]) };
}

export function askButtons(askEventId: number, options: readonly string[]): NoticeButton[] {
  return options.map((label, index) => ({ label, data: `${ASK_PREFIX}:${askEventId}:${index}` }));
}

/**
 * BULLPEN-198: the outside-ticket answer an ask tap chose, from Bullpen's own record of the question; undefined unless
 * that question offered all of "Add to the queue", "Start now" and "Not now" (another question's "Not now" is not one).
 */
export function askOutsideAnswer(db: DatabaseSync, tap: { eventId: number; optionIndex: number }): string | undefined {
  const ask = storedAsk(db, tap.eventId);
  if (ask === undefined || !OUTSIDE_START_OPTIONS.every((option) => ask.options.includes(option))) return undefined;
  return ask.options[tap.optionIndex];
}

/** A question's stored options; empty when it has none. */
export function askOptions(db: DatabaseSync, eventId: number): string[] {
  return storedAsk(db, eventId)?.options ?? [];
}

/** The stored option a tap chose. */
export function askOptionText(db: DatabaseSync, tap: { eventId: number; optionIndex: number }): string | undefined {
  return storedAsk(db, tap.eventId)?.options[tap.optionIndex];
}

/** The option a question's own record recommends. */
export function askRecommendedOption(db: DatabaseSync, eventId: number): string | undefined {
  const row = db.prepare("SELECT json_extract(payload, '$.recommended.option') AS option FROM events WHERE id = ? AND kind = 'ask'").get(eventId);
  return typeof row?.['option'] === 'string' ? row['option'] : undefined;
}

/**
 * BULLPEN-456: the tickets a tapped question was about: the ticket the question was stored for, else every ticket its
 * text names (a question about several outside tickets). Empty when it names none, so the tap approves nothing.
 */
export function askTappedTickets(db: DatabaseSync, tap: { eventId: number }): string[] {
  const row = db.prepare("SELECT ticket, json_extract(payload, '$.ticket') AS payload_ticket FROM events WHERE id = ? AND kind = 'ask'").get(tap.eventId);
  if (row === undefined) return [];
  const stored = row['ticket'] ?? row['payload_ticket'];
  if (typeof stored === 'string' && stored !== '') return [stored.toUpperCase()];
  const named = storedAsk(db, tap.eventId)?.question.match(/\b[A-Z][A-Z0-9]*-\d+\b/gi) ?? [];
  return [...new Set(named.map((id) => id.toUpperCase()))];
}

function storedAsk(db: DatabaseSync, eventId: number): { question: string; options: string[] } | undefined {
  const row = db.prepare("SELECT payload FROM events WHERE id = ? AND kind = 'ask'").get(eventId);
  if (row === undefined) return undefined;
  const payload: unknown = JSON.parse(String(row['payload']));
  if (typeof payload !== 'object' || payload === null) return undefined;
  const question = (payload as Record<string, unknown>)['question'];
  const options = (payload as Record<string, unknown>)['options'];
  if (typeof question !== 'string' || !Array.isArray(options)) return undefined;
  return { question, options: options.map(String) };
}

/**
 * The message a tap stands for, or undefined if the data names no stored option. The lead is written
 * by code and starts with "Kevin tapped", so it can never be read as an owner command such as /approve.
 * The question and option were written by Leon (often from ticket or coordinator text), so they are
 * fenced: the tap is Kevin's choice of that option, not his own words. The turn's message id is the
 * bot's message that carried the buttons. BULLPEN-198: a tap on "Add to the queue", "Start now" or "Not now" adds a
 * code-written line saying what it lets Leon do (outsideAnswerNote).
 */
export function askTapText(db: DatabaseSync, data: string): string | undefined {
  const match = TAP_PATTERN.exec(data);
  if (match === null || isWithdrawnButton(db, data)) return undefined;
  const ask = storedAsk(db, Number(match[1]));
  const option = ask?.options[Number(match[2])];
  if (ask === undefined || option === undefined) return undefined;
  const detail = JSON.stringify({ question: ask.question, option });
  const note = askOutsideAnswer(db, { eventId: Number(match[1]), optionIndex: Number(match[2]) }) === undefined ? undefined : outsideAnswerNote(option);
  return `Kevin tapped option ${Number(match[2]) + 1} of a question you asked him.\n${fenceUntrusted('leon', detail)}${note === undefined ? '' : `\n${note}`}`;
}

/** BULLPEN-53: the `answer` event command that records Kevin's first tap on an ask's buttons. */
const ASK_TAP_COMMAND = 'ask_tap';

/** BULLPEN-53: true once Kevin tapped one of this ask's buttons. */
export function askTapped(db: DatabaseSync, askEventId: number): boolean {
  const row = db
    .prepare("SELECT 1 AS hit FROM events WHERE kind = 'answer' AND json_extract(payload, '$.command') = ? AND json_extract(payload, '$.askEventId') = ? LIMIT 1")
    .get(ASK_TAP_COMMAND, askEventId);
  return row !== undefined;
}

/**
 * BULLPEN-53: Kevin's tap on an ask button. The first tap on a question is recorded and returns `first`; a tap on a
 * question already tapped or answered returns `repeat` and must do nothing more (Kevin taps again when the
 * acknowledgement did not reach his phone). Undefined for data that is no ask button.
 */
export function recordAskTap(db: DatabaseSync, redactor: Redactor, data: string): 'first' | 'repeat' | undefined {
  const tap = parseAskTap(data);
  if (tap === undefined) return undefined;
  // A button on a question the queue clear withdrew does nothing: it is treated as a repeat tap.
  if (askTapped(db, tap.eventId) || isAnswered(db, tap.eventId) || isWithdrawnButton(db, data)) {
    appendEvent(db, redactor, { actor: 'bullpen', kind: 'warn', payload: { stage: 'ask_tap_repeat', askEventId: tap.eventId, optionIndex: tap.optionIndex } });
    return 'repeat';
  }
  // The chosen option's words are stored with the index, so the answer reads on its own.
  const option = storedAsk(db, tap.eventId)?.options[tap.optionIndex];
  appendEvent(db, redactor, { actor: 'kevin', kind: 'answer', payload: { command: ASK_TAP_COMMAND, askEventId: tap.eventId, optionIndex: tap.optionIndex, ...(option === undefined ? {} : { option }) } });
  return 'first';
}
