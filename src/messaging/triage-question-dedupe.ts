import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { BlockedQuestion } from '../triage/events.js';

export const QUESTION_SHOWN_KIND = 'triage_question_shown';

export function questionKey(question: BlockedQuestion): string {
  return createHash('sha256').update(JSON.stringify([question.question, question.options, question.version ?? null])).digest('hex');
}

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
