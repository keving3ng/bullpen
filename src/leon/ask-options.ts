/**
 * Enforces tap-to-answer for ask_kevin (BULLPEN-26). Leon kept writing choices into the question and
 * passing no options, so Kevin got no buttons. When options are missing:
 * - a question that lists choices is refused, telling Leon to pass them as options;
 * - a yes/no question gets Yes/No buttons;
 * - an open question is sent as it is.
 */

export const YES_NO_OPTIONS: readonly string[] = ['Yes', 'No'];
export const CHOICES_IN_TEXT_REFUSAL =
  'not sent: the question lists choices. Pass them in options (2-4 short labels, under 40 characters) and keep the question to one line without the choices.';

const LABELLED_LIST_PATTERN = /\b(?:options?|choices?)\s*:/i;
const LIST_ITEM_PATTERN = /(?:^|\s)(?:\d[.)]|[-•*])\s+\S/g;
const MIN_LIST_ITEMS = 2;
const ALTERNATIVES_PATTERN = /\bor\b/i;
const SENTENCE_SPLIT_PATTERN = /(?<=[.!?])\s+/;
const YES_NO_OPENERS: readonly string[] = [
  'should', 'shall', 'can', 'could', 'do', 'does', 'did', 'is', 'are', 'was', 'will', 'would', 'may', 'ok', 'okay',
];
const OR_NOT_PATTERN = /\bor not\b/i;

function lastSentence(question: string): string {
  const sentences = question.trim().split(SENTENCE_SPLIT_PATTERN);
  return sentences[sentences.length - 1] ?? '';
}

/** True when the text offers alternatives: a labelled or itemised list, or "A or B" in the question itself. */
export function listsChoices(question: string): boolean {
  if (LABELLED_LIST_PATTERN.test(question)) return true;
  if ((question.match(LIST_ITEM_PATTERN) ?? []).length >= MIN_LIST_ITEMS) return true;
  const asked = lastSentence(question);
  return ALTERNATIVES_PATTERN.test(asked) && !OR_NOT_PATTERN.test(asked);
}

/** True when the question's last sentence opens like a yes/no question ("Should I…?", "Is it…?"). */
export function isYesNoQuestion(question: string): boolean {
  const asked = lastSentence(question);
  if (!asked.endsWith('?')) return false;
  const opener = asked.split(/\s+/)[0]?.toLowerCase().replace(/[^a-z]/g, '') ?? '';
  return YES_NO_OPENERS.includes(opener);
}

export type AskOptionsResult = { ok: true; options: string[] } | { ok: false; reason: string };

/** The options to send: Leon's own, else Yes/No for a yes/no question, else none. Refuses choices written into the text. */
export function resolveAskOptions(question: string, options: readonly string[] | undefined): AskOptionsResult {
  if (options !== undefined && options.length > 0) return { ok: true, options: [...options] };
  if (listsChoices(question)) return { ok: false, reason: CHOICES_IN_TEXT_REFUSAL };
  if (isYesNoQuestion(question)) return { ok: true, options: [...YES_NO_OPTIONS] };
  return { ok: true, options: [] };
}
