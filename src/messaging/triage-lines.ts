import { flattenDirectiveText } from '../directive-notice.js';
import type { BlockedQuestion } from '../triage/events.js';

/**
 * Tess's question messages, sent after the morning brief with a tap button per option. The brief itself only
 * says how many there are (BULLPEN-50); the question text (Tess's or code's) is flattened to one line and capped.
 */

export const MAX_QUESTION_LINE_LENGTH = 160;

function capped(text: string): string {
  return flattenDirectiveText(text, MAX_QUESTION_LINE_LENGTH);
}

/** "Tess asks (POUR-9): <question>": the text of the question's button message. */
export function tessAsksLine(question: BlockedQuestion): string {
  return `Tess asks (${capped(question.ticket)}): ${capped(question.question)}`;
}
