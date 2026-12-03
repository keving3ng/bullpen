import { flattenDirectiveText } from '../directive-notice.js';
import type { BlockedQuestion, TriageTotals } from '../triage/events.js';

/**
 * The morning brief's triage lines: totals since the previous brief, then each blocked ticket's question
 * (Tess's text, so it is flattened to one line and capped like other untrusted text in the brief).
 */

export const MAX_QUESTION_LINE_LENGTH = 160;
const ELLIPSIS = '…';
const SEPARATOR = ' · ';

function capped(text: string): string {
  const flat = flattenDirectiveText(text);
  if (flat.length <= MAX_QUESTION_LINE_LENGTH) return flat;
  return `${flat.slice(0, MAX_QUESTION_LINE_LENGTH - ELLIPSIS.length)}${ELLIPSIS}`;
}

/** No lines when triage did nothing in the window. */
export function triageBriefLines(totals: TriageTotals, questions: readonly BlockedQuestion[]): string[] {
  if (totals.ready + totals.duplicate + totals.blocked === 0) return [];
  const head = `Triage: ${totals.ready} to Ready${SEPARATOR}${totals.duplicate} cancelled as duplicate${SEPARATOR}${totals.blocked} blocked with a question`;
  return [head, ...questions.map((item) => `- ${capped(item.ticket)}: ${capped(item.question)}`)];
}
