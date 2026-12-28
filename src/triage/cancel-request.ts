import { REVIEW_COMMENT_PREFIX } from '../audit/tickets.js';
import type { WorkbenchComment, WorkbenchTaskDetail } from '../clients/workbench.js';
import { OWNER_RECORD_PREFIX } from '../owner-record-prefix.js';
import { REFUSAL_COMMENT_PREFIX } from '../release/refusal-report.js';
import { withoutUntrusted } from '../untrusted.js';

const TRIAGE_COMMENT_PREFIX = 'Triage (Tess):';
const VERB = String.raw`(?:cancel|stop|withdraw|close|drop|abandon|kill|scrap)`;
const DONE_VERB = String.raw`(?:cancell?ed|stopped|withdrawn|closed|dropped|abandoned|killed|scrapped)`;
const TARGET = String.raw`(?:(?:this|that)(?:\s+(?:ticket|task|one))?|it|the\s+(?:ticket|task|work|request|issue))`;
const END = String.raw`(?:\s+(?:now|please|then|too|thanks))?\s*[.!]?\s*$`;
const SUBJECT = String.raw`(?:this|it|that|the\s+ticket|ticket|task)`;
const REQUEST_NOUN = String.raw`(?:ticket|task|work|request|issue|one|idea|proposal|suggestion|feature\s+request|change\s+request|bug\s+report)`;
const DETERMINED_NOUN = String.raw`(?:this|that|the|my|our)\s+(?:(?:earlier|previous|original)\s+)?${REQUEST_NOUN}`;
const PREPOSITION = String.raw`in|on|at|by|for\s+now|with|without|to\s+avoid|per|due|given|pending|during|following|until|till|after|before`;
const CONJUNCTION = String.raw`and|but|or|so|because|since|as|while|when|though|although|which|that`;
const ADVERB = String.raw`now|then|today|yesterday|tonight|again|here|instead|anyway|also|too|please|thanks|altogether|entirely|completely|fully|totally|formally|officially`;
const AFTER_OBJECT = String.raw`(?:\s*(?:$|[.!;(:—–]|-\s)|\s+(?:${PREPOSITION}|${CONJUNCTION}|${ADVERB})\b)`;
const AFTER_NO_OBJECT = String.raw`(?:${END}|\s+(?:because|since)\b|\s*[(:—–])`;
const CONDITION = /^\s*(?:if|when|whenever|unless|once|after|before|while)\b/i;

const REQUEST_PATTERNS: readonly RegExp[] = [
  new RegExp(String.raw`\b${VERB}\s+(?:work(?:ing)?\s+on\s+)?${TARGET}${END}`, 'i'),
  new RegExp(String.raw`\b(?:please|pls|plz)\s+${VERB}(?:\s+(?:work(?:ing)?\s+on\s+)?${TARGET})?${END}`, 'i'),
  new RegExp(String.raw`\b(?:should|must|can|could|please)\s+(?:be|have\s+been)\s+${DONE_VERB}${END}`, 'i'),
  new RegExp(String.raw`\b${SUBJECT}\s+(?:is|was|has\s+been|have\s+been)\s+${DONE_VERB}${END}`, 'i'),
  new RegExp(String.raw`\bconsider\s+${TARGET}\s+${DONE_VERB}${END}`, 'i'),
  new RegExp(String.raw`^\s*${VERB}\s*[.!]?\s*$`, 'i'),
  new RegExp(String.raw`^\s*(?:${SUBJECT}\s+(?:is\s+)?)?no\s+longer\s+(?:needed|wanted|relevant|required)${END}`, 'i'),
];

const NEGATED_SPAN = new RegExp(String.raw`\b(?:don'?t|do\s+not|never|not|no\s+need\s+to)\b[^;]*?(?=\bplease\b(?!,)|;|$)`, 'gi');

function withdrawalOf(ticketId: string): RegExp {
  const object = String.raw`(?:this|that|it|${DETERMINED_NOUN}(?:\s+${ticketId})?|(?:ticket\s+)?${ticketId})`;
  return new RegExp(String.raw`\b(?:i|we)\s+withdraw(?:\s+${object}${AFTER_OBJECT}|${AFTER_NO_OBJECT})`, 'i');
}

function sentenceAsksToCancel(sentence: string, patterns: readonly RegExp[]): boolean {
  if (CONDITION.test(sentence)) return false;
  const unnegated = sentence.replace(NEGATED_SPAN, ' ');
  return unnegated.split(/[,;]\s*/).some((clause) => patterns.some((pattern) => pattern.test(clause)));
}

function asksToCancel(body: string, ticketId: string): boolean {
  if ([TRIAGE_COMMENT_PREFIX, REVIEW_COMMENT_PREFIX, REFUSAL_COMMENT_PREFIX, OWNER_RECORD_PREFIX].some((prefix) => body.trimStart().startsWith(prefix))) return false;
  const patterns = [...REQUEST_PATTERNS, withdrawalOf(ticketId)];
  return withoutUntrusted(body).split(/(?<=[.!?\n;])\s*/).some((sentence) => sentenceAsksToCancel(sentence, patterns));
}

function isTrustedCommenter(comment: WorkbenchComment, ticket: WorkbenchTaskDetail, trusted: readonly string[]): boolean {
  return comment.actor === ticket.createdBy || trusted.includes(comment.actor);
}

export function hasCancelRequest(comments: readonly WorkbenchComment[], ticket: WorkbenchTaskDetail, trusted: readonly string[]): boolean {
  return comments.some((comment) => isTrustedCommenter(comment, ticket, trusted) && asksToCancel(comment.body, ticket.id));
}
