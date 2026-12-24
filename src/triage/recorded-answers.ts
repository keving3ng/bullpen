import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient, WorkbenchComment } from '../clients/workbench.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import type { TriageCandidate } from './select.js';

/**
 * Comments that record an answer Kevin already gave (his words, reported by the agent that recorded them). Only these
 * authors count: a comment from anyone else never stops a question. A matching comment only stops a repeat question; it
 * never counts as Kevin's approval, and it never starts or moves a ticket.
 */
export const RECORDED_ANSWER_AUTHORS: ReadonlySet<string> = new Set(['claude-mac']);
const ANSWER_PATTERN = /\bKevin\b[^.\n?]*\b(approved|answered|decided|chose|said)\b/i;
/** A sentence that negates or conditions the answer keeps the question open. */
const NOT_AN_ANSWER = /\b(not|no|never|until|unless|if|whether|maybe|pending|waiting)\b|\?/i;
const COMMENT_LIMIT = 50;

export function hasRecordedAnswer(comments: readonly WorkbenchComment[]): boolean {
  return comments.some((comment) => RECORDED_ANSWER_AUTHORS.has(comment.actor) && ANSWER_PATTERN.test(comment.body) && !NOT_AN_ANSWER.test(comment.body));
}

/**
 * Drops a ready candidate that has no Bullpen triage record but already has an answer from Kevin in its Workbench
 * comments: Tess does not ask it again. A failed comment read keeps the candidate (it is asked as before) and is logged.
 */
export async function withoutRecordedAnswers(
  deps: { db: DatabaseSync; redactor: Redactor; workbench: Pick<WorkbenchClient, 'listComments'> },
  candidates: readonly TriageCandidate[],
  triaged: ReadonlySet<string>,
): Promise<TriageCandidate[]> {
  const kept: TriageCandidate[] = [];
  for (const candidate of candidates) {
    if (candidate.ticket.status !== 'ready' || triaged.has(candidate.ticket.id.toUpperCase())) {
      kept.push(candidate);
      continue;
    }
    const answered = await readsAsAnswered(deps, candidate.ticket.id);
    if (!answered) {
      kept.push(candidate);
      continue;
    }
    appendEvent(deps.db, deps.redactor, { actor: 'triage', kind: 'triage_skipped', ticket: candidate.ticket.id, payload: { ticket: candidate.ticket.id, reason: 'recorded_answer' } });
  }
  return kept;
}

async function readsAsAnswered(deps: { db: DatabaseSync; redactor: Redactor; workbench: Pick<WorkbenchClient, 'listComments'> }, ticketId: string): Promise<boolean> {
  try {
    return hasRecordedAnswer(await deps.workbench.listComments(ticketId, COMMENT_LIMIT));
  } catch (error) {
    appendEvent(deps.db, deps.redactor, { actor: 'triage', kind: 'error', payload: { stage: 'recorded_answers', ticket: ticketId, message: error instanceof Error ? error.message : String(error) } });
    return false;
  }
}
