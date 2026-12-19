import type { WorkbenchComment, WorkbenchTaskDetail } from '../clients/workbench.js';

/**
 * BULLPEN-231: a ticket whose latest comments ask for it to be cancelled, stopped or withdrawn is left alone by
 * triage (no model query, no question, no status change) and reported as a `cancel_requested` skip. A comment
 * can only make triage do less, so an untrusted commenter gains nothing by writing one.
 *
 * Triage's own comments ("Triage (Tess): cancelled as a duplicate ...") never count. A request with a
 * negation in front ("don't cancel this") does not count either.
 */

const TRIAGE_COMMENT_PREFIX = 'Triage (Tess):';
const VERB = String.raw`(?:cancel|stop|withdraw|close|drop|abandon|kill|scrap)`;
const DONE_VERB = String.raw`(?:cancell?ed|stopped|withdrawn|closed|dropped|abandoned|killed|scrapped)`;
const TARGET = String.raw`(?:this|it|that|the\s+(?:ticket|task|work|request|issue))`;

const REQUEST_PATTERNS: readonly RegExp[] = [
  // "cancel this", "please stop it", "withdraw the ticket", "stop working on this"
  // BULLPEN-231: "stop it from retrying" describes a bug; a target followed by a clause word is not an order to stop.
  new RegExp(String.raw`\b${VERB}\s+(?:work(?:ing)?\s+on\s+)?${TARGET}\b(?!\s+(?:from|when|if|after|while|so|because|and|to|on|with|in|at|for)\b)`, 'i'),
  // "please cancel", "pls withdraw"
  new RegExp(String.raw`\b(?:please|pls|plz)\s+${VERB}\b`, 'i'),
  // "this should be cancelled", "can it be withdrawn", "consider this withdrawn"
  new RegExp(String.raw`\b(?:should|must|can|could|please)\s+(?:be|have\s+been)\s+${DONE_VERB}\b`, 'i'),
  // "this is cancelled", "it was withdrawn", "the ticket has been dropped": the subject is the ticket, not a thing it describes
  new RegExp(String.raw`\b(?:this|it|that|ticket|task)\s+(?:is|was|has\s+been|have\s+been)\s+${DONE_VERB}\b`, 'i'),
  new RegExp(String.raw`\bconsider\s+${TARGET}\s+${DONE_VERB}\b`, 'i'),
  // "cancel." or "Cancel" as the whole comment
  new RegExp(String.raw`^\s*${VERB}\s*[.!]?\s*$`, 'i'),
  new RegExp(String.raw`\bno\s+longer\s+(?:needed|wanted|relevant|required)\b`, 'i'),
  new RegExp(String.raw`\b(?:i|we)\s+withdraw\b`, 'i'),
];

const NEGATED = new RegExp(String.raw`\b(?:don'?t|do\s+not|never|not|no\s+need\s+to)\s+(?:\w+\s+){0,2}${VERB}\b`, 'i');

function asksToCancel(body: string): boolean {
  if (body.trimStart().startsWith(TRIAGE_COMMENT_PREFIX)) return false;
  return body.split(/(?<=[.!?\n])\s*/).some((sentence) => !NEGATED.test(sentence) && REQUEST_PATTERNS.some((pattern) => pattern.test(sentence)));
}

/**
 * BULLPEN-231: only the ticket's own author or a trusted actor (the built-in trusted creators, dispatch-authority.ts)
 * can ask for a cancel. Any other commenter cannot keep a ticket out of triage.
 */
function isTrustedCommenter(comment: WorkbenchComment, ticket: WorkbenchTaskDetail, trusted: readonly string[]): boolean {
  return comment.actor === ticket.createdBy || trusted.includes(comment.actor);
}

/**
 * True when any of the ticket's latest comments from a trusted commenter asks for it to be cancelled, stopped or withdrawn.
 * `trusted`: the built-in trusted creators (dispatch-authority.ts), passed in by the runner.
 */
export function hasCancelRequest(comments: readonly WorkbenchComment[], ticket: WorkbenchTaskDetail, trusted: readonly string[]): boolean {
  return comments.some((comment) => isTrustedCommenter(comment, ticket, trusted) && asksToCancel(comment.body));
}
