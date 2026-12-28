import { ticketPrefixOf } from '../config.js';
import { errorMessage } from '../errors.js';
import { isKevinsBlocker } from '../kevin-hold.js';
import { ADD_TO_QUEUE_OPTION, START_NOW_OPTION } from '../outside-answers.js';
import type { QuestionToCheck } from '../question-check.js';
import { appendEvent } from '../store/events.js';
import { findTicketCodes } from '../store/ticket-summaries.js';
import { LEON_ACTOR } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

export const SENT_BACK =
  'not sent: a second agent judged this yours to settle, not Kevin\'s. This is not his answer and approves nothing: anything that needs his yes still does. Settle it within your own authority, or leave the ticket with a next step an agent owns. Do not reword it and ask again.';

const KEVIN_ONLY_CATEGORIES: readonly string[] = ['money_or_player_data', 'logins_access_or_approval_rules', 'deleting_data', 'first_time_public'];
const START_OPTIONS: readonly string[] = [ADD_TO_QUEUE_OPTION, START_NOW_OPTION];

interface LeonQuestion {
  category: string;
  questions: QuestionToCheck['questions'];
  title?: string;
  ticket?: string;
}

function isExempt(deps: LeonToolDeps, asked: LeonQuestion): boolean {
  if (deps.turn.current().kind === 'kevin_telegram' || KEVIN_ONLY_CATEGORIES.includes(asked.category)) return true;
  return asked.questions.some((entry) => entry.options.some((option) => START_OPTIONS.includes(option)));
}

function namedTickets(deps: LeonToolDeps, asked: LeonQuestion): string[] {
  const text = [asked.title ?? '', ...asked.questions.flatMap((entry) => [entry.question, ...entry.options])].join('\n');
  const named = findTicketCodes(text, deps.projects.map(ticketPrefixOf));
  return [...new Set([...(asked.ticket === undefined ? [] : [asked.ticket.toUpperCase()]), ...named])];
}

export async function sentBackToLeon(deps: LeonToolDeps, asked: LeonQuestion): Promise<boolean> {
  if (isExempt(deps, asked)) return false;
  const ids = namedTickets(deps, asked);
  try {
    const states = await Promise.all(ids.map((id) => deps.workbench.getTicketState(id)));
    if (states.some((state) => state.ticket.status === 'blocked' && isKevinsBlocker(state.blocker))) return false;
    const tickets = states.map((state) => state.ticket);
    const blockedBecause = states.flatMap((state) => (state.blocker === undefined ? [] : [state.blocker.reason]));
    return await deps.questionCheck({ asker: 'leon', category: asked.category, title: asked.title, questions: asked.questions, tickets, blockedBecause });
  } catch (error) {
    appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'error', payload: { stage: 'question_check', tickets: ids, message: errorMessage(error) } });
    return false;
  }
}
