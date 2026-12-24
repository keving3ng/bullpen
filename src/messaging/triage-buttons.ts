import type { BlockedQuestion } from '../triage/events.js';
import { flattenDirectiveText } from '../directive-notice.js';
import type { NoticeButton } from './notifier.js';
import { RECOMMENDED_MARK } from '../triage/recommendation.js';

/**
 * Tap-to-answer buttons for Tess's blocked questions. Only code builds them: callback_data names the stored
 * `triage` event and the option's index (`triage:<eventId>:<index>`), so a tap is resolved from Bullpen's own
 * record, never from text Telegram sends back. A tap is accepted only from Kevin (the Telegram owner gate).
 */

const TRIAGE_TAP_PREFIX = 'triage';
const TRIAGE_TAP_PATTERN = /^triage:(\d+):(\d+)$/;
const MAX_BUTTON_LABEL_CHARS = 60;

export interface TriageTap {
  eventId: number;
  optionIndex: number;
}

/** BULLPEN-421: the notice ref Tess's question goes out under, so its delivery to Kevin is on record (typed-start.ts). */
export function triageNoticeRef(eventId: number): string {
  return `${TRIAGE_TAP_PREFIX}:${eventId}`;
}

export function triageButtons(question: BlockedQuestion): NoticeButton[] {
  return question.options.map((option, index) => ({
    label: flattenDirectiveText(`${question.ticket}: ${option}${option === question.recommended?.option ? RECOMMENDED_MARK : ''}`, MAX_BUTTON_LABEL_CHARS),
    data: `${TRIAGE_TAP_PREFIX}:${question.eventId}:${index}`,
  }));
}

/** The tap this callback data names, or undefined when it is not a triage button. */
export function parseTriageTap(data: string): TriageTap | undefined {
  const match = TRIAGE_TAP_PATTERN.exec(data);
  if (match === null) return undefined;
  const eventId = Number(match[1]);
  const optionIndex = Number(match[2]);
  if (!Number.isSafeInteger(eventId) || !Number.isSafeInteger(optionIndex)) return undefined;
  return { eventId, optionIndex };
}
