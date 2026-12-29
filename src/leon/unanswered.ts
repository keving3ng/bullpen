import type { DatabaseSync } from 'node:sqlite';
import { askOptions, askTapped, askTappedTickets } from '../messaging/ask-buttons.js';
import { seriesAnswers, storedSeries } from '../messaging/ask-series.js';
import { isWithdrawnButton } from '../messaging/withdrawn-buttons.js';
import { shownQuestions } from '../triage/typed-start.js';
import { explicitOrder, withHyphens } from './kevin-words.js';
import { askNoticeRef, choicesGoingAhead, storedTicketAsk, TICKET_ASK_OPEN_MS } from './ticket-decisions.js';
import type { AnsweredQuestion, UnansweredTicket } from './turn-context.js';

interface OpenQuestion {
  eventId: number;
  tickets: readonly string[];
  goingAhead: readonly string[];
}

function goingAhead(db: DatabaseSync, eventId: number): string[] {
  const ask = storedTicketAsk(db, eventId);
  if (ask === undefined) return choicesGoingAhead({ ticket: '', options: askOptions(db, eventId), closing: {}, recommended: undefined });
  return choicesGoingAhead(ask).filter((option) => ask.resolving.includes(ask.options.indexOf(option)));
}

function isWithdrawnAsk(db: DatabaseSync, eventId: number): boolean {
  return isWithdrawnButton(db, `${askNoticeRef(eventId)}:0`);
}

function decided(db: DatabaseSync, eventId: number): boolean {
  const row = db
    .prepare("SELECT 1 AS hit FROM events WHERE kind = 'ticket_decision' AND json_extract(payload, '$.askEventId') = ? AND json_extract(payload, '$.result') IS NOT 'recorded' LIMIT 1")
    .get(eventId);
  return row !== undefined;
}

function seriesCompleted(db: DatabaseSync, eventId: number): boolean {
  const series = storedSeries(db, eventId);
  return series !== undefined && seriesAnswers(db, series).length >= series.questions.length;
}

function isOpenAsk(db: DatabaseSync, eventId: number): boolean {
  return !isWithdrawnAsk(db, eventId) && !decided(db, eventId) && !askTapped(db, eventId) && !seriesCompleted(db, eventId);
}

function reachedKevin(db: DatabaseSync, eventId: number): boolean {
  const sent = db.prepare('SELECT 1 AS hit FROM notices WHERE ref = ? AND sent = 1 LIMIT 1').get(askNoticeRef(eventId));
  return sent !== undefined && !isWithdrawnAsk(db, eventId);
}

function replacedOnItsTicket(db: DatabaseSync, eventId: number): boolean {
  const ask = storedTicketAsk(db, eventId);
  if (ask === undefined) return false;
  const later = db.prepare("SELECT id FROM events WHERE kind = 'ask' AND ticket = ? AND id > ?").all(ask.ticket, eventId);
  return later.map((row) => Number(row['id'])).some((id) => storedTicketAsk(db, id) !== undefined && reachedKevin(db, id));
}

function askQuestions(db: DatabaseSync, now: Date): OpenQuestion[] {
  const since = new Date(now.getTime() - TICKET_ASK_OPEN_MS).toISOString();
  const rows = db.prepare("SELECT id FROM events WHERE kind = 'ask' AND ts >= ? ORDER BY id ASC").all(since);
  const open = rows.map((row) => Number(row['id'])).filter((eventId) => isOpenAsk(db, eventId) && !replacedOnItsTicket(db, eventId));
  return open.map((eventId) => ({ eventId, tickets: askTappedTickets(db, { eventId }).map((id) => id.toUpperCase()), goingAhead: goingAhead(db, eventId) }));
}

function openQuestions(db: DatabaseSync, now: Date): OpenQuestion[] {
  const triage = shownQuestions(db, now).map(({ question }) => ({ eventId: question.eventId, tickets: [question.ticket.toUpperCase()], goingAhead: [] }));
  return [...askQuestions(db, now), ...triage];
}

function answeredGoingAhead(questions: readonly OpenQuestion[], ticket: string, answered: AnsweredQuestion | undefined): boolean {
  const option = answered?.declined === true ? undefined : answered?.option;
  if (option === undefined || answered?.tickets.includes(ticket) !== true) return false;
  const about = questions.filter((question) => question.tickets.includes(ticket));
  return about.every((question) => question.eventId === answered.askEventId && question.goingAhead.includes(option));
}

function unansweredTicket(text: string, ticket: string): UnansweredTicket {
  const ordered = explicitOrder(withHyphens(text, [ticket.replace(/-\d+$/, '')]), ticket);
  return ordered === undefined ? { ticket } : { ticket, ordered };
}

export function unansweredTickets(db: DatabaseSync, text: string, answered: AnsweredQuestion | undefined, now: Date): UnansweredTicket[] {
  const questions = openQuestions(db, now);
  const tickets = [...new Set(questions.flatMap((question) => question.tickets))];
  return tickets.filter((ticket) => !answeredGoingAhead(questions, ticket, answered)).map((ticket) => unansweredTicket(text, ticket));
}
