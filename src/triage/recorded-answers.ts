import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient, WorkbenchComment } from '../clients/workbench.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { ticketTextFingerprint } from './select.js';
import type { TriageCandidate } from './select.js';

/**
 * Comments that record an answer Kevin already gave (his words, reported by the agent that recorded them). Only these
 * authors count: a comment from anyone else never stops a question. A matching comment only stops a repeat question; it
 * never counts as Kevin's approval, and it never starts or moves a ticket.
 */
export const RECORDED_ANSWER_AUTHORS: ReadonlySet<string> = new Set(['claude-mac']);
/** Strict on purpose: a missed record only asks Kevin again, a false one leaves a ticket ready to start. */
/** The sentence must open with the record itself and name what was picked ("option …" or his quoted word). */
const ANSWER_PATTERN = /^\s*(?:Coordinator reports that )?Kevin\s+(?:(?:has\s+)?(?:approved|chose)\s+(?:option\b|["“(])|answered\b[^.\n?]*\bwith\s+["“]approved["”])/i;
/** Any comment on the ticket, from anyone, that takes an answer back or says one is still wanted keeps the question open: asking again is the safe side. */
const TAKEN_BACK = /\b(withdr(?:aw|ew)(?:s|n|ing|al)?|retract(?:s|ed|ing|ion)?|revok(?:e|es|ed|ing)|revers(?:e|es|ed|ing|al)|reopen(?:s|ed|ing)?|rescind(?:s|ed|ing)?|overturn(?:s|ed)?|no longer|not approved|ask again|changed (?:his|their) mind|still needs)\b/i;
const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/gi;
/** A sentence that negates or conditions the answer keeps the question open; the rest of the comment is not read for it. */
const NOT_AN_ANSWER = /\b(not|no|never|until|unless|if|whether|maybe|pending|waiting|wait|park|parked|parking|cancel|hold|against)\b|n['’]t\b|\?/i;
const SENTENCE_BREAK = /(?<=[.?!])\s+|\n+/;
const COMMENT_LIMIT = 50;

function isAnswerSentence(sentence: string, ticketId: string): boolean {
  // A sentence naming another ticket records that ticket's answer.
  const namesAnother = (sentence.match(TICKET_ID) ?? []).some((id) => id.toUpperCase() !== ticketId.toUpperCase());
  return ANSWER_PATTERN.test(sentence) && !NOT_AN_ANSWER.test(sentence) && !namesAnother;
}

export function hasRecordedAnswer(comments: readonly WorkbenchComment[], ticketId: string): boolean {
  if (comments.some((comment) => TAKEN_BACK.test(comment.body))) return false;
  const trusted = comments.filter((comment) => RECORDED_ANSWER_AUTHORS.has(comment.actor));
  return trusted.some((comment) => comment.body.split(SENTENCE_BREAK).some((sentence) => isAnswerSentence(sentence, ticketId)));
}

/**
 * Drops a ready candidate that has no Bullpen triage record but already has an answer from Kevin in its Workbench
 * comments: Tess does not ask it again. A failed comment read keeps the candidate (it is asked as before) and is logged.
 */
export async function withoutRecordedAnswers(
  deps: { db: DatabaseSync; redactor: Redactor; workbench: Pick<WorkbenchClient, 'listComments'> },
  candidates: readonly TriageCandidate[],
  triaged: ReadonlySet<string>,
  /** True for an outside ticket: it always gets the provenance question, which no comment can answer. */
  needsProvenance: (candidate: TriageCandidate) => boolean,
): Promise<TriageCandidate[]> {
  const kept: TriageCandidate[] = [];
  for (const candidate of candidates) {
    if (candidate.ticket.status !== 'ready' || triaged.has(candidate.ticket.id.toUpperCase()) || needsProvenance(candidate)) {
      kept.push(candidate);
      continue;
    }
    const fingerprint = ticketTextFingerprint(candidate.ticket);
    const skippedAt = skippedFingerprint(deps.db, candidate.ticket.id);
    // The text changed since the answer stopped a question: the answer may not fit it any more, so it is asked again.
    const rewritten = skippedAt !== undefined && skippedAt !== fingerprint;
    if (rewritten || !(await readsAsAnswered(deps, candidate.ticket.id))) {
      kept.push(candidate);
      continue;
    }
    if (skippedAt === undefined) recordSkip(deps, candidate.ticket.id, fingerprint);
  }
  return kept;
}

const SKIP_REASON = 'recorded_answer';

/** The ticket text as it was when its recorded answer first stopped a question, or undefined if none ever did. */
function skippedFingerprint(db: DatabaseSync, ticketId: string): string | undefined {
  const row = db
    .prepare("SELECT json_extract(payload, '$.textFingerprint') AS fingerprint FROM events WHERE kind = 'triage_skipped' AND ticket = ? AND json_extract(payload, '$.reason') = ? ORDER BY id ASC LIMIT 1")
    .get(ticketId, SKIP_REASON);
  return row === undefined ? undefined : String(row['fingerprint']);
}

function recordSkip(deps: { db: DatabaseSync; redactor: Redactor }, ticketId: string, textFingerprint: string): void {
  appendEvent(deps.db, deps.redactor, { actor: 'triage', kind: 'triage_skipped', ticket: ticketId, payload: { ticket: ticketId, reason: SKIP_REASON, textFingerprint } });
}

async function readsAsAnswered(deps: { db: DatabaseSync; redactor: Redactor; workbench: Pick<WorkbenchClient, 'listComments'> }, ticketId: string): Promise<boolean> {
  try {
    return hasRecordedAnswer(await deps.workbench.listComments(ticketId, COMMENT_LIMIT), ticketId);
  } catch (error) {
    appendEvent(deps.db, deps.redactor, { actor: 'triage', kind: 'error', payload: { stage: 'recorded_answers', ticket: ticketId, message: error instanceof Error ? error.message : String(error) } });
    return false;
  }
}
