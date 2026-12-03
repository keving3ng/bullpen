/**
 * How a directive's text is quoted in messages Bullpen sends Kevin (the standing-rule notice and the
 * /approve reply). The text was written by Leon and may come from injected content, so it is shown
 * on one line, with no double quotes that could fake the end of the quotation, and capped.
 */
export const MAX_QUOTED_DIRECTIVE_LENGTH = 300;
const ELLIPSIS = '…';
const WHITESPACE_RUN = /\s+/g;
const DOUBLE_QUOTES = /["“”]/g;
const SINGLE_QUOTE = "'";

/** One line, double quotes turned into single quotes, at most `max` chars (ellipsis included; default MAX_QUOTED_DIRECTIVE_LENGTH). */
export function flattenDirectiveText(text: string, max: number = MAX_QUOTED_DIRECTIVE_LENGTH): string {
  const flat = text.replace(WHITESPACE_RUN, ' ').replace(DOUBLE_QUOTES, SINGLE_QUOTE).trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - ELLIPSIS.length)}${ELLIPSIS}`;
}

export function standingRuleNotice(id: number, text: string): string {
  return `New standing rule #${id} proposed: "${flattenDirectiveText(text)}". Reply /approve ${id} to activate.`;
}
