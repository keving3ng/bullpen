import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { BlockedQuestion } from '../triage/events.js';

/** The event kind that records a question shown to Kevin, so the same question is not shown again. */
export const QUESTION_SHOWN_KIND = 'triage_question_shown';

/**
 * Identifies a question by its text, options and ticket version. A question on a re-versioned ticket is a new one, so
 * its buttons (bound to the version) are live, and the superseded ones are not the ones Kevin is asked to tap.
 */
export function questionKey(question: BlockedQuestion): string {
  return createHash('sha256').update(JSON.stringify([question.question, question.options, question.version ?? null])).digest('hex');
}

/** At most one question per ticket: the latest of each (the input is oldest first). */
export function latestQuestionPerTicket(questions: readonly BlockedQuestion[]): BlockedQuestion[] {
  const byTicket = new Map<string, BlockedQuestion>();
  for (const question of questions) byTicket.set(question.ticket, question);
  return [...byTicket.values()];
}

export function questionAlreadyShown(db: DatabaseSync, question: BlockedQuestion): boolean {
  return db.prepare(
    `SELECT 1 FROM events WHERE kind = ? AND ticket = ? AND json_extract(payload, '$.key') = ? LIMIT 1`,
  ).get(QUESTION_SHOWN_KIND, question.ticket, questionKey(question)) !== undefined;
}
