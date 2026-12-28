import type { BlockedQuestion } from '../triage/events.js';
import { flattenDirectiveText } from '../directive-notice.js';
import type { NoticeButton } from './notifier.js';
import { RECOMMENDED_MARK } from '../triage/recommendation.js';

const TRIAGE_TAP_PREFIX = 'triage';
const TRIAGE_TAP_PATTERN = /^triage:(\d+):(\d+)$/;
const MAX_BUTTON_LABEL_CHARS = 60;

export interface TriageTap {
  eventId: number;
  optionIndex: number;
  messageId?: number;
  typed?: string;
}

export function triageNoticeRef(eventId: number): string {
  return `${TRIAGE_TAP_PREFIX}:${eventId}`;
}

export function triageButtons(question: BlockedQuestion): NoticeButton[] {
  return question.options.map((option, index) => {
    const mark = option === question.recommended?.option ? RECOMMENDED_MARK : '';
    return {
      label: `${flattenDirectiveText(`${question.ticket}: ${option}`, MAX_BUTTON_LABEL_CHARS - mark.length)}${mark}`,
      data: `${TRIAGE_TAP_PREFIX}:${question.eventId}:${index}`,
    };
  });
}

export function parseTriageTap(data: string): TriageTap | undefined {
  const match = TRIAGE_TAP_PATTERN.exec(data);
  if (match === null) return undefined;
  const eventId = Number(match[1]);
  const optionIndex = Number(match[2]);
  if (!Number.isSafeInteger(eventId) || !Number.isSafeInteger(optionIndex)) return undefined;
  return { eventId, optionIndex };
}
