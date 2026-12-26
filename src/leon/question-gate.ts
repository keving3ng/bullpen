import { errorMessage } from '../errors.js';
import { ADD_TO_QUEUE_OPTION, START_NOW_OPTION } from '../outside-answers.js';
import type { QuestionToCheck } from '../question-check.js';
import { appendEvent } from '../store/events.js';
import { LEON_ACTOR } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

export const SENT_BACK =
  'not sent: a second agent judged this yours to settle, not Kevin\'s. This is not his answer and approves nothing: anything that needs his yes still does. Settle it within your own authority, or leave the ticket with a next step an agent owns. Do not reword it and ask again.';

const START_OPTIONS: readonly string[] = [ADD_TO_QUEUE_OPTION, START_NOW_OPTION];

interface LeonQuestion {
  category: string;
  questions: QuestionToCheck['questions'];
  ticket?: string;
}

function isExempt(deps: LeonToolDeps, asked: LeonQuestion): boolean {
  if (deps.turn.current().kind === 'kevin_telegram') return true;
  return asked.questions.some((entry) => entry.options.some((option) => START_OPTIONS.includes(option)));
}

export async function sentBackToLeon(deps: LeonToolDeps, asked: LeonQuestion): Promise<boolean> {
  if (isExempt(deps, asked)) return false;
  const checked: QuestionToCheck = { asker: 'leon', category: asked.category, questions: asked.questions };
  if (asked.ticket === undefined) return deps.questionCheck(checked);
  try {
    return await deps.questionCheck({ ...checked, ticket: await deps.workbench.getTicket(asked.ticket.toUpperCase()) });
  } catch (error) {
    appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'error', payload: { stage: 'question_check', ticket: asked.ticket, message: errorMessage(error) } });
    return false;
  }
}
