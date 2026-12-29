import type { DatabaseSync } from 'node:sqlite';
import { askOptions, askRecommendedOption, askTappedTickets } from '../messaging/ask-buttons.js';
import { ADD_TO_QUEUE_OPTION } from '../outside-answers.js';
import { shownQuestions } from '../triage/typed-start.js';
import { isExplicitOrder, withHyphens } from './kevin-words.js';
import { latestAskIds, openTicketAsks, picksOrAgrees, storedTicketAsk, typedTicketAsk, yesMeansOne } from './ticket-decisions.js';

const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/gi;

interface OpenQuestion {
  eventId: number;
  tickets: readonly string[];
  options: string[];
  yesIsClear: boolean;
}

function ticketIds(text: string): string[] {
  return [
    ...new Set((text.match(TICKET_ID) ?? []).map((id) => id.toUpperCase())),
  ];
}

function looseYesIsClear(
  db: DatabaseSync,
  eventId: number,
  options: string[],
): boolean {
  const recommended = askRecommendedOption(db, eventId);
  if (recommended !== undefined) return recommended === ADD_TO_QUEUE_OPTION;
  return yesMeansOne({
    ticket: '',
    options,
    resolving: [],
    closing: {},
    recommended,
  });
}

function looseQuestions(db: DatabaseSync): OpenQuestion[] {
  return latestAskIds(db)
    .filter((eventId) => storedTicketAsk(db, eventId) === undefined)
    .map((eventId) => {
      const options = askOptions(db, eventId);
      const tickets = askTappedTickets(db, { eventId }).map((id) =>
        id.toUpperCase(),
      );
      return {
        eventId,
        tickets,
        options,
        yesIsClear: looseYesIsClear(db, eventId, options),
      };
    });
}

function openQuestions(db: DatabaseSync, now: Date): OpenQuestion[] {
  const stored = openTicketAsks(db, now).map((ask) => ({
    eventId: ask.eventId,
    tickets: [ask.ticket.toUpperCase()],
    options: ask.options,
    yesIsClear: yesMeansOne(ask),
  }));
  const triage = shownQuestions(db, now).map(({ question }) => ({
    eventId: question.eventId,
    tickets: [question.ticket.toUpperCase()],
    options: question.options,
    yesIsClear: false,
  }));
  return [...stored, ...looseQuestions(db), ...triage];
}

function spokenTo(
  db: DatabaseSync,
  text: string,
  now: Date,
): number | undefined {
  const [latest, another] = latestAskIds(db);
  if (latest === undefined) return typedTicketAsk(db, text, now)?.eventId;
  return another === undefined ? latest : undefined;
}

function answers(
  question: OpenQuestion,
  ticket: string,
  text: string,
): boolean {
  return picksOrAgrees(
    { ticket, options: question.options },
    text,
    question.yesIsClear,
  );
}

function settledByUnnamed(
  db: DatabaseSync,
  questions: OpenQuestion[],
  text: string,
  now: Date,
): OpenQuestion[] {
  const latest = spokenTo(db, text, now);
  const picked = questions.filter((question) =>
    question.options.some(
      (option) => option.toLowerCase() === text.trim().toLowerCase(),
    ),
  );
  const only = picked.length === 1 ? picked : [];
  return [
    ...only,
    ...questions.filter(
      (question) =>
        question.eventId === latest &&
        question.tickets.some((ticket) => answers(question, ticket, text)),
    ),
  ];
}

function settles(
  question: OpenQuestion,
  ticket: string,
  text: string,
): boolean {
  const named = ticketIds(text);
  return (
    named.includes(ticket) &&
    named.every((id) => question.tickets.includes(id)) &&
    answers(question, ticket, text)
  );
}

export function unansweredTickets(
  db: DatabaseSync,
  text: string,
  now: Date,
): string[] {
  const questions = openQuestions(db, now);
  const unnamed =
    ticketIds(text).length === 0
      ? settledByUnnamed(db, questions, text, now)
      : [];
  return [...new Set(questions.flatMap((question) => question.tickets))].filter(
    (ticket) => {
      const said = withHyphens(text, [ticket.replace(/-\d+$/, '')]);
      if (isExplicitOrder(said, ticket)) return false;
      const about = questions.filter((question) =>
        question.tickets.includes(ticket),
      );
      return !about.some(
        (question) =>
          unnamed.includes(question) || settles(question, ticket, said),
      );
    },
  );
}
