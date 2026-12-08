import type { DatabaseSync } from 'node:sqlite';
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

const LESSON_PATTERN = /^lesson:(keep|drop):(\d+)$/;

/** BULLPEN-92: Keep and Drop under an offered lesson; a tap is Kevin sending /lesson keep|drop <id>. */
export function lessonButtons(lessonId: number): NoticeButton[] {
  return [{ label: `Keep #${lessonId}`, data: `lesson:keep:${lessonId}` }, { label: `Drop #${lessonId}`, data: `lesson:drop:${lessonId}` }];
}

/** The message a tap stands for: /approve <id> or /lesson keep|drop <id> for Bullpen's own buttons, else the ask answer (askTapText). */
export function buttonTapText(db: DatabaseSync, data: string): string | undefined {
  const approve = APPROVE_PATTERN.exec(data);
  if (approve !== null) return `/approve ${Number(approve[1])}`;
  const lesson = LESSON_PATTERN.exec(data);
  if (lesson !== null) return `/lesson ${lesson[1]} ${Number(lesson[2])}`;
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
 * bot's message that carried the buttons.
 */
export function askTapText(db: DatabaseSync, data: string): string | undefined {
  const match = TAP_PATTERN.exec(data);
  if (match === null) return undefined;
  const ask = storedAsk(db, Number(match[1]));
  const option = ask?.options[Number(match[2])];
  if (ask === undefined || option === undefined) return undefined;
  const detail = JSON.stringify({ question: ask.question, option });
  return `Kevin tapped option ${Number(match[2]) + 1} of a question you asked him.\n${fenceUntrusted('leon', detail)}`;
}
