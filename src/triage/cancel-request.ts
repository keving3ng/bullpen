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
const TARGET = String.raw`(?:(?:this|that)(?:\s+(?:ticket|task|one))?|it|the\s+(?:ticket|task|work|request|issue))`;
/**
 * BULLPEN-236 (release reviewer on BULLPEN-231): a request ends its sentence ("cancel this.", "this is cancelled now"),
 * so bug-report wording that goes on ("drop the request body", "it was closed unexpectedly") never counts.
 */
const END = String.raw`(?:\s+(?:now|please|then|too|thanks))?\s*[.!]?\s*$`;
const SUBJECT = String.raw`(?:this|it|that|the\s+ticket|ticket|task)`;
/** "If the cache is full, drop it": a condition describes behaviour, it is not an order. */
const CONDITION = /^\s*(?:if|when|whenever|unless|once|after|before|while)\b/i;

const REQUEST_PATTERNS: readonly RegExp[] = [
  // "cancel this", "please stop it", "withdraw the ticket", "please stop working on this", "please cancel"
  new RegExp(String.raw`\b${VERB}\s+(?:work(?:ing)?\s+on\s+)?${TARGET}${END}`, 'i'),
  new RegExp(String.raw`\b(?:please|pls|plz)\s+${VERB}(?:\s+(?:work(?:ing)?\s+on\s+)?${TARGET})?${END}`, 'i'),
  // "this should be cancelled", "can it be withdrawn"
  new RegExp(String.raw`\b(?:should|must|can|could|please)\s+(?:be|have\s+been)\s+${DONE_VERB}${END}`, 'i'),
  // "this is cancelled now", "the ticket has been dropped": the subject is the ticket, not a thing it describes
  new RegExp(String.raw`\b${SUBJECT}\s+(?:is|was|has\s+been|have\s+been)\s+${DONE_VERB}${END}`, 'i'),
  new RegExp(String.raw`\bconsider\s+${TARGET}\s+${DONE_VERB}${END}`, 'i'),
  // "cancel." or "Cancel" as the whole comment
  new RegExp(String.raw`^\s*${VERB}\s*[.!]?\s*$`, 'i'),
  // "No longer needed.", "this is no longer needed", never "the old flag is no longer needed"
  new RegExp(String.raw`^\s*(?:${SUBJECT}\s+(?:is\s+)?)?no\s+longer\s+(?:needed|wanted|relevant|required)${END}`, 'i'),
  new RegExp(String.raw`\b(?:i|we)\s+withdraw\b`, 'i'),
];

const NEGATION = String.raw`\b(?:don'?t|do\s+not|never|not|no\s+need\s+to)`;
const NEGATED = new RegExp(String.raw`${NEGATION}\b.*\b${VERB}\b`, 'i');
/**
 * A negation that ends its clause, alone or with a bare verb, applies to the clauses after it:
 * "Please don't, under any circumstances, cancel this", "Don't cancel, close, or drop this ticket".
 */
const DANGLING_NEGATION = new RegExp(String.raw`${NEGATION}(?:\s+(?:\w+\s+){0,2}${VERB})?\s*$`, 'i');
/** A negation with no verb after it in its clause ("Please do not under any circumstances"): it negates the clauses after it. */
const NEGATION_WITHOUT_VERB = new RegExp(String.raw`${NEGATION}\b(?!.*\b${VERB}\b)(?=.*\b(?:under|ever|yet|for\s+now|right\s+now|for\s+the\s+moment|at\s+this\s+point|today|at\s+all|in\s+any|for\s+any|anyway)\b)`, 'i');

/**
 * BULLPEN-315: a negation only hides a request in its own clause, so "Don't stop the build; please cancel this ticket."
 * still counts. A dangling negation ("Please don't, ...", "Don't cancel, ...") negates the rest of the sentence.
 */
function sentenceAsksToCancel(sentence: string): boolean {
  if (CONDITION.test(sentence)) return false;
  for (const clause of sentence.split(/[,;]\s*/)) {
    if (DANGLING_NEGATION.test(clause) || NEGATION_WITHOUT_VERB.test(clause)) return false;
    // A colon quotes or reports someone else's words ('the docs say: cancel this'); unclear wording never counts.
    if (clause.includes(':')) return false;
    if (!NEGATED.test(clause) && REQUEST_PATTERNS.some((pattern) => pattern.test(clause))) return true;
  }
  return false;
}

function asksToCancel(body: string): boolean {
  if (body.trimStart().startsWith(TRIAGE_COMMENT_PREFIX)) return false;
  // Each clause is tested alone ("Please cancel this ticket, the app is going away"); a sentence under a condition never counts.
  return body.split(/(?<=[.!?\n])\s*/).some(sentenceAsksToCancel);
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
