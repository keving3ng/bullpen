import { REVIEW_COMMENT_PREFIX } from '../audit/tickets.js';
import type { WorkbenchComment, WorkbenchTaskDetail } from '../clients/workbench.js';
import { REFUSAL_COMMENT_PREFIX } from '../release/refusal-report.js';

const TRIAGE_COMMENT_PREFIX = 'Triage (Tess):';
const VERB = String.raw`(?:cancel|stop|withdraw|close|drop|abandon|kill|scrap)`;
const DONE_VERB = String.raw`(?:cancell?ed|stopped|withdrawn|closed|dropped|abandoned|killed|scrapped)`;
const TARGET = String.raw`(?:(?:this|that)(?:\s+(?:ticket|task|one))?|it|the\s+(?:ticket|task|work|request|issue))`;
const END = String.raw`(?:\s+(?:now|please|then|too|thanks))?\s*[.!]?\s*$`;
const SUBJECT = String.raw`(?:this|it|that|the\s+ticket|ticket|task)`;
const OWN_REQUEST = String.raw`(?:this|that|it|(?:this|that|the|my|our)\s+(?:(?:earlier|previous|original)\s+)?(?:ticket|task|work|request|issue|one))`;
const REASON = String.raw`(?:\s+(?:because|since|as|for\s+now|and\s+(?:i|we|will))\b|\s*(?:[—–(:]|-\s))`;
const NAMED_NOUN = String.raw`(?:this|that|the|my|our)\s+(?:(?:earlier|previous|original)\s+)?(?:ticket|task|request|idea|proposal|feature\s+request|bug\s+report)`;
const NAMED_REASON = String.raw`\s+(?:in\s+favou?r\s+of|so|due\s+to|until)\b`;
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
  const named = String.raw`(?:${NAMED_NOUN}(?:\s+${ticketId})?|(?:ticket\s+)?${ticketId})`;
  const namedWithdrawal = String.raw`\s+${named}(?:\s+entirely)?(?:${END}|${REASON}|${NAMED_REASON})`;
  const otherWithdrawal = String.raw`(?:\s+${OWN_REQUEST})?(?:${END}|${REASON})`;
  return new RegExp(String.raw`\b(?:i|we)\s+withdraw(?:${namedWithdrawal}|${otherWithdrawal})`, 'i');
}

function sentenceAsksToCancel(sentence: string, patterns: readonly RegExp[]): boolean {
  if (CONDITION.test(sentence)) return false;
  const unnegated = sentence.replace(NEGATED_SPAN, ' ');
  return unnegated.split(/[,;]\s*/).some((clause) => patterns.some((pattern) => pattern.test(clause)));
}

function asksToCancel(body: string, ticketId: string): boolean {
  if ([TRIAGE_COMMENT_PREFIX, REVIEW_COMMENT_PREFIX, REFUSAL_COMMENT_PREFIX].some((prefix) => body.trimStart().startsWith(prefix))) return false;
  const patterns = [...REQUEST_PATTERNS, withdrawalOf(ticketId)];
  return body.split(/(?<=[.!?\n;])\s*/).some((sentence) => sentenceAsksToCancel(sentence, patterns));
}

function isTrustedCommenter(comment: WorkbenchComment, ticket: WorkbenchTaskDetail, trusted: readonly string[]): boolean {
  return comment.actor === ticket.createdBy || trusted.includes(comment.actor);
}

export function hasCancelRequest(comments: readonly WorkbenchComment[], ticket: WorkbenchTaskDetail, trusted: readonly string[]): boolean {
  return comments.some((comment) => isTrustedCommenter(comment, ticket, trusted) && asksToCancel(comment.body, ticket.id));
}
