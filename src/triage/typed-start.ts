import type { DatabaseSync } from 'node:sqlite';
import { isPlainYes } from '../leon/ticket-decisions.js';
import { isWithinOfferWindow } from '../leon/word-reply.js';
import { singleQuestion } from '../messaging/kevin-format.js';
import type { Notice } from '../messaging/notifier.js';
import { triageButtons, triageNoticeRef } from '../messaging/triage-buttons.js';
import type { TriageTap } from '../messaging/triage-buttons.js';
import { START_NOW_OPTION } from '../outside-answers.js';
import { storedBlockedQuestion } from './events.js';
import type { BlockedQuestion } from './events.js';
import { isOpenTriageQuestion, saidNotNow } from './tap.js';

export const TYPED_START_OPEN_MS = 7 * 24 * 60 * 60 * 1000;
const LATER_NOTICE_KINDS = "('conversation_reply', 'command_reply', 'question', 'approval_request')";
const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/gi;

export type TypedStart = { kind: 'start'; tap: TriageTap } | { kind: 'point'; text: string } | { kind: 'ask_again'; question: BlockedQuestion };

interface ShownQuestion {
  question: BlockedQuestion;
  noticeId: number;
}

export function shownQuestions(db: DatabaseSync, now: Date): ShownQuestion[] {
  const since = new Date(now.getTime() - TYPED_START_OPEN_MS).toISOString();
  const rows = db
    .prepare("SELECT MAX(id) AS id, ref FROM notices WHERE sent = 1 AND topic IS NULL AND ref LIKE 'triage:%' AND ts >= ? GROUP BY ref")
    .all(since);
  const shown: ShownQuestion[] = [];
  for (const row of rows) {
    const match = /^triage:(\d+)$/.exec(String(row['ref']));
    const question = match === null ? undefined : storedBlockedQuestion(db, Number(match[1]));
    if (question !== undefined && isOpenTriageQuestion(db, question)) shown.push({ question, noticeId: Number(row['id']) });
  }
  return shown.sort((a, b) => a.noticeId - b.noticeId);
}

function isStartQuestion(question: BlockedQuestion): boolean {
  return question.provenance && question.options.includes(START_NOW_OPTION);
}

function startTap(question: BlockedQuestion): TypedStart {
  return { kind: 'start', tap: { eventId: question.eventId, optionIndex: question.options.indexOf(START_NOW_OPTION) } };
}

function isStillFresh(db: DatabaseSync, shown: ShownQuestion, now: Date): boolean {
  const notice = db.prepare('SELECT ts FROM notices WHERE id = ?').get(shown.noticeId);
  const later = db.prepare('SELECT 1 AS hit FROM notices WHERE id > ? AND sent = 1 AND topic IS NULL LIMIT 1').get(shown.noticeId);
  return later === undefined && isWithinOfferWindow(String(notice?.['ts']), now);
}

function startOrAskAgain(db: DatabaseSync, shown: ShownQuestion, now: Date): TypedStart {
  return isStillFresh(db, shown, now) ? startTap(shown.question) : { kind: 'ask_again', question: shown.question };
}

function yesMeansStart(db: DatabaseSync, question: BlockedQuestion): boolean {
  if (saidNotNow(db, question.eventId) || askedSince(db, question)) return false;
  return question.recommended === undefined;
}

function askedSince(db: DatabaseSync, question: BlockedQuestion): boolean {
  return db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'ask' AND actor = 'leon' AND ticket = ? AND id > ? LIMIT 1").get(question.ticket, question.eventId) !== undefined;
}

function newestAskShown(db: DatabaseSync, question: BlockedQuestion): boolean {
  const shown = db.prepare("SELECT 1 AS hit FROM notices WHERE sent = 1 AND ref = 'ask:' || (SELECT MAX(id) FROM events WHERE kind = 'ask' AND ticket = ?)");
  return shown.get(question.ticket) !== undefined;
}

function pointToButtons(tickets: readonly string[]): TypedStart {
  return { kind: 'point', text: `Your yes did not answer a question: tap a button on the one you mean (${tickets.join(', ')}).` };
}

function lastShown(db: DatabaseSync, shown: readonly ShownQuestion[]): ShownQuestion | undefined {
  const last = shown.at(-1);
  if (last === undefined) return undefined;
  const later = db.prepare(`SELECT 1 AS hit FROM notices WHERE id > ? AND sent = 1 AND kind IN ${LATER_NOTICE_KINDS} LIMIT 1`).get(last.noticeId);
  return later === undefined ? last : undefined;
}

export function typedStartOf(db: DatabaseSync, text: string, now: Date): TypedStart | undefined {
  if (!isPlainYes(text)) return undefined;
  const named = new Set((text.match(TICKET_ID) ?? []).map((id) => id.toUpperCase()));
  const shown = shownQuestions(db, now);
  if (named.size > 0) {
    const starts = shown.filter((entry) => isStartQuestion(entry.question) && named.has(entry.question.ticket.toUpperCase()));
    const only = starts.length === 1 && named.size === 1 ? starts[0] : undefined;
    if (only === undefined || (askedSince(db, only.question) && newestAskShown(db, only.question))) return undefined;
    return yesMeansStart(db, only.question) ? startOrAskAgain(db, only, now) : pointToButtons([only.question.ticket]);
  }
  const last = lastShown(db, shown);
  if (last === undefined) return undefined;
  const lastReply = db.prepare(`SELECT MAX(id) AS id FROM notices WHERE sent = 1 AND kind IN ('conversation_reply', 'command_reply')`).get();
  const pending = shown.filter((entry) => entry.noticeId > Number(lastReply?.['id'] ?? 0));
  const tickets = [...new Set(pending.map((entry) => entry.question.ticket))];
  if (tickets.length === 1 && isStartQuestion(last.question) && yesMeansStart(db, last.question)) return startOrAskAgain(db, last, now);
  return pointToButtons(tickets);
}

export interface TypedStartDeps {
  db: DatabaseSync;
  now: () => Date;
  tap: (tap: TriageTap, typedYes: boolean) => Promise<void>;
  notify: (notice: Notice) => Promise<unknown>;
}

function askedAgain(question: BlockedQuestion): Notice {
  const { recommended } = question;
  const asked = recommended === undefined ? question.question : singleQuestion({ question: question.question, option: recommended.option, reason: recommended.reason });
  return {
    kind: 'question',
    text: `Nothing was started: your yes came after other messages or more than 30 minutes. Tap, or answer this again.\n${asked}`,
    ref: triageNoticeRef(question.eventId),
    buttons: triageButtons(question),
    tickets: [{ id: question.ticket }],
    bypassQueue: 'conversation',
  };
}

export function createTypedStartHandler(deps: TypedStartDeps): (text: string, messageId: number) => Promise<boolean> {
  return async (text, messageId) => {
    const found = typedStartOf(deps.db, text, deps.now());
    if (found === undefined) return false;
    if (found.kind === 'start') await deps.tap({ ...found.tap, messageId, typed: text }, true);
    else if (found.kind === 'ask_again') await deps.notify(askedAgain(found.question));
    else await deps.notify({ kind: 'command_reply', text: found.text });
    return true;
  };
}
