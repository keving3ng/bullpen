import { flattenDirectiveText } from '../directive-notice.js';
import type { BlockedQuestion, TriageTotals } from '../triage/events.js';

/**
 * The morning brief's triage lines: totals since the previous brief (plus tickets stuck right now), then
 * each blocked ticket's question (Tess's or code's text, flattened to one line and capped).
 */

export const MAX_QUESTION_LINE_LENGTH = 160;
const SEPARATOR = ' · ';

function capped(text: string): string {
  return flattenDirectiveText(text, MAX_QUESTION_LINE_LENGTH);
}

/** "Tess asks (POUR-9): <question>": a brief line, and the text of the question's button message. */
export function tessAsksLine(question: BlockedQuestion): string {
  return `Tess asks (${capped(question.ticket)}): ${capped(question.question)}`;
}

function totalsLine(totals: TriageTotals, stuck: number): string {
  const parts = [`${totals.ready} to Ready`, `${totals.duplicate} cancelled as duplicate`, `${totals.blocked} blocked with a question`];
  if (stuck > 0) parts.push(`${stuck} stuck`);
  return `Triage: ${parts.join(SEPARATOR)}`;
}

/** No lines when triage did nothing in the window and nothing is stuck. */
export function triageBriefLines(totals: TriageTotals, questions: readonly BlockedQuestion[], stuck: number): string[] {
  if (totals.ready + totals.duplicate + totals.blocked + stuck === 0) return [];
  return [totalsLine(totals, stuck), ...questions.map((question) => `- ${tessAsksLine(question)}`)];
}
