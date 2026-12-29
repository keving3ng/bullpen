import type { DatabaseSync } from 'node:sqlite';
import { askOptions, askRecommendedOption, askTapped, askTappedTickets } from '../messaging/ask-buttons.js';
import { isWithdrawnButton } from '../messaging/withdrawn-buttons.js';
import { ADD_TO_QUEUE_OPTION } from '../outside-answers.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { shownQuestions } from '../triage/typed-start.js';
import { explicitOrder, isGoAhead, withHyphens } from './kevin-words.js';
import { askNoticeRef, choicesGoingAhead, latestAskIds, openTicketAsks, storedTicketAsk, TICKET_ASK_OPEN_MS, typedTicketAsk, yesMeansOne } from './ticket-decisions.js';
import type { TicketAsk } from './ticket-decisions.js';
import type { AnsweredQuestion, UnansweredTicket } from './turn-context.js';

const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/gi;
const TYPED_ANSWER_COMMAND = 'ask_typed';

interface OpenQuestion {
  eventId: number;
  tickets: readonly string[];
  goingAhead: readonly string[];
  yesIsClear: boolean;
  loose: boolean;
  reachable: boolean;
}

export interface TypedReply {
  text: string;
  answered: AnsweredQuestion | undefined;
  voice: boolean;
}

function ticketIds(text: string): string[] {
  return [...new Set((text.match(TICKET_ID) ?? []).map((id) => id.toUpperCase()))];
}

function storedQuestion(ask: TicketAsk): OpenQuestion {
  const goingAhead = choicesGoingAhead(ask).filter((option) => ask.resolving.includes(ask.options.indexOf(option)));
  return { eventId: ask.eventId, tickets: [ask.ticket.toUpperCase()], goingAhead, yesIsClear: yesMeansOne(ask), loose: false, reachable: true };
}

function typedAnswerRecorded(db: DatabaseSync, eventId: number): boolean {
  const row = db
    .prepare("SELECT 1 AS hit FROM events WHERE kind = 'answer' AND json_extract(payload, '$.command') = ? AND json_extract(payload, '$.askEventId') = ? LIMIT 1")
    .get(TYPED_ANSWER_COMMAND, eventId);
  return row !== undefined;
}

function askIdsSince(db: DatabaseSync, now: Date): number[] {
  const since = new Date(now.getTime() - TICKET_ASK_OPEN_MS).toISOString();
  const rows = db.prepare("SELECT id FROM events WHERE kind = 'ask' AND ts >= ? ORDER BY id ASC").all(since);
  return rows.map((row) => Number(row['id']));
}

function isOpenLooseAsk(db: DatabaseSync, eventId: number): boolean {
  if (storedTicketAsk(db, eventId) !== undefined) return false;
  if (askTapped(db, eventId) || typedAnswerRecorded(db, eventId)) return false;
  return !isWithdrawnButton(db, `${askNoticeRef(eventId)}:0`);
}

function looseQuestion(db: DatabaseSync, eventId: number, tickets: readonly string[], latest: readonly number[]): OpenQuestion {
  const options = askOptions(db, eventId);
  const recommended = askRecommendedOption(db, eventId);
  const choice = { ticket: '', options, resolving: [], closing: {}, recommended: undefined };
  const yesIsClear = recommended === undefined ? yesMeansOne(choice) : recommended === ADD_TO_QUEUE_OPTION;
  return { eventId, tickets, goingAhead: choicesGoingAhead(choice), yesIsClear, loose: true, reachable: latest.includes(eventId) };
}

function looseQuestions(db: DatabaseSync, now: Date): OpenQuestion[] {
  const latest = latestAskIds(db);
  const named = askIdsSince(db, now).map((eventId) => ({ eventId, tickets: askTappedTickets(db, { eventId }).map((id) => id.toUpperCase()) }));
  return named.filter(({ eventId }) => isOpenLooseAsk(db, eventId)).map(({ eventId, tickets }) => {
    const later = new Set(named.filter((other) => other.eventId > eventId).flatMap((other) => other.tickets));
    return looseQuestion(db, eventId, tickets.filter((ticket) => !later.has(ticket)), latest);
  });
}

function openQuestions(db: DatabaseSync, now: Date): OpenQuestion[] {
  const stored = openTicketAsks(db, now).map(storedQuestion);
  const triage = shownQuestions(db, now).map(({ question }) => ({ eventId: question.eventId, tickets: [question.ticket.toUpperCase()], goingAhead: [], yesIsClear: false, loose: false, reachable: false }));
  return [...stored, ...looseQuestions(db, now), ...triage];
}

function spokenTo(db: DatabaseSync, text: string, now: Date): number | undefined {
  const [latest, another] = latestAskIds(db);
  if (latest === undefined) return typedTicketAsk(db, text, now)?.eventId;
  return another === undefined ? latest : undefined;
}

function picked(question: OpenQuestion, { answered }: TypedReply): boolean {
  if (answered?.option === undefined || answered.declined === true) return false;
  return question.goingAhead.includes(answered.option) && question.tickets.some((ticket) => answered.tickets.includes(ticket));
}

function agreed(db: DatabaseSync, question: OpenQuestion, { text }: TypedReply, now: Date): boolean {
  if (!question.reachable || !question.yesIsClear || !isGoAhead(text)) return false;
  const named = ticketIds(text);
  return named.length === 0 ? question.eventId === spokenTo(db, text, now) : named.every((id) => question.tickets.includes(id));
}

function unansweredTicket(text: string, ticket: string): UnansweredTicket {
  const ordered = explicitOrder(withHyphens(text, [ticket.replace(/-\d+$/, '')]), ticket);
  return ordered === undefined ? { ticket } : { ticket, ordered };
}

export function settleReply(db: DatabaseSync, redactor: Redactor, reply: TypedReply, now: Date): UnansweredTicket[] {
  const questions = openQuestions(db, now);
  const settled = questions.filter((question) => picked(question, reply) || agreed(db, question, reply, now));
  const open = new Set(questions.filter((question) => !settled.includes(question)).flatMap((question) => question.tickets));
  const unanswered = [...open].map((ticket) => unansweredTicket(reply.text, ticket));
  for (const question of reply.voice ? [] : settled.filter((each) => each.loose)) {
    appendEvent(db, redactor, { actor: 'kevin', kind: 'answer', payload: { command: TYPED_ANSWER_COMMAND, askEventId: question.eventId } });
  }
  return unanswered;
}
