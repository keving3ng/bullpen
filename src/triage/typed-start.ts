import type { DatabaseSync } from 'node:sqlite';
import { isPlainYes } from '../leon/ticket-decisions.js';
import type { TriageTap } from '../messaging/triage-buttons.js';
import { START_NOW_OPTION } from '../outside-answers.js';
import { storedBlockedQuestion } from './events.js';
import type { BlockedQuestion } from './events.js';
import { isOpenTriageQuestion, saidNotNow } from './tap.js';

/**
 * BULLPEN-421: Kevin's typed yes in his private chat, read against Tess's questions he has on screen.
 * - A plain yes ("yes", "ok", "go ahead"; never "yes?") that answers a start question ("Add it to the queue, or start it
 *   now?") for exactly one ticket counts as his "Start now" tap on it, under the tap's own rules (tap.ts).
 * - It answers a start question when the question is the last thing Bullpen showed him (no reply or other question came
 *   after it), or when the yes names that ticket ("yes POUR-9").
 * - A bare yes while one of Tess's questions is the last thing he was shown, but no single start question, is not
 *   swallowed: he gets one short line pointing to the buttons.
 * - Anything else (no Tess question showing, or a yes naming another ticket) is left to the rest of the router.
 * Only questions delivered to Kevin count (the notice under triageNoticeRef was sent), within TYPED_START_OPEN_MS.
 */

/** A start question older than this is not answered by a typed yes (its button still works). */
export const TYPED_START_OPEN_MS = 7 * 24 * 60 * 60 * 1000;
/** Kevin-facing notices: one sent after a question means the yes may answer that one instead. */
const LATER_NOTICE_KINDS = "('conversation_reply', 'command_reply', 'question', 'approval_request')";
const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/gi;

export type TypedStart = { kind: 'start'; tap: TriageTap } | { kind: 'point'; text: string };

interface ShownQuestion {
  question: BlockedQuestion;
  /** The notices row id of its latest delivery to Kevin. */
  noticeId: number;
}

function shownQuestions(db: DatabaseSync, now: Date): ShownQuestion[] {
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

/**
 * A yes to a question Leon recommended against starting could mean "yes, as you recommend", so it starts nothing.
 * A question stored before recommendations has none.
 */
// Deliberate: every outside question now recommends "Not now", so a typed yes on it only points to the buttons.
// It starts only a question stored without a recommendation (asked before recommendations existed).
function yesMeansStart(db: DatabaseSync, question: BlockedQuestion): boolean {
  // Nor after he tapped "Not now", or once Leon has asked about the ticket again: the yes may not be about this.
  if (saidNotNow(db, question.eventId) || askedSince(db, question)) return false;
  return question.recommended === undefined;
}

function askedSince(db: DatabaseSync, question: BlockedQuestion): boolean {
  return db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'ask' AND actor = 'leon' AND ticket = ? AND id > ? LIMIT 1").get(question.ticket, question.eventId) !== undefined;
}

function pointToButtons(tickets: readonly string[]): TypedStart {
  return { kind: 'point', text: `Your yes did not answer a question: tap a button on the one you mean (${tickets.join(', ')}).` };
}

/** The question shown to Kevin last, when nothing he was shown or told came after it. */
function lastShown(db: DatabaseSync, shown: readonly ShownQuestion[]): ShownQuestion | undefined {
  const last = shown.at(-1);
  if (last === undefined) return undefined;
  const later = db.prepare(`SELECT 1 AS hit FROM notices WHERE id > ? AND sent = 1 AND kind IN ${LATER_NOTICE_KINDS} LIMIT 1`).get(last.noticeId);
  return later === undefined ? last : undefined;
}

/** What Kevin's typed text does to Tess's start questions, or undefined when it is not a yes they can take. */
export function typedStartOf(db: DatabaseSync, text: string, now: Date): TypedStart | undefined {
  if (!isPlainYes(text)) return undefined;
  const named = new Set((text.match(TICKET_ID) ?? []).map((id) => id.toUpperCase()));
  const shown = shownQuestions(db, now);
  if (named.size > 0) {
    const starts = shown.filter((entry) => isStartQuestion(entry.question) && named.has(entry.question.ticket.toUpperCase()));
    const only = starts.length === 1 && named.size === 1 ? starts[0] : undefined;
    if (only === undefined) return undefined;
    return yesMeansStart(db, only.question) ? startTap(only.question) : pointToButtons([only.question.ticket]);
  }
  const last = lastShown(db, shown);
  if (last === undefined) return undefined;
  // Every question shown after the last reply Kevin got: a yes could mean any of them.
  const lastReply = db.prepare(`SELECT MAX(id) AS id FROM notices WHERE sent = 1 AND kind IN ('conversation_reply', 'command_reply')`).get();
  const pending = shown.filter((entry) => entry.noticeId > Number(lastReply?.['id'] ?? 0));
  const tickets = [...new Set(pending.map((entry) => entry.question.ticket))];
  if (tickets.length === 1 && isStartQuestion(last.question) && yesMeansStart(db, last.question)) return startTap(last.question);
  return pointToButtons(tickets);
}

export interface TypedStartDeps {
  db: DatabaseSync;
  now: () => Date;
  /** The handler Kevin's tap on a Tess button goes to (createTriageTapHandler); `typedYes` only changes its comment. */
  tap: (tap: TriageTap, typedYes: boolean) => Promise<void>;
  notify: (notice: { kind: 'command_reply'; text: string }) => Promise<unknown>;
}

/** The router's hook: true when Kevin's typed text was handled here (started as a tap, or pointed to the buttons). */
export function createTypedStartHandler(deps: TypedStartDeps): (text: string) => Promise<boolean> {
  return async (text) => {
    const found = typedStartOf(deps.db, text, deps.now());
    if (found === undefined) return false;
    if (found.kind === 'start') await deps.tap(found.tap, true);
    else await deps.notify({ kind: 'command_reply', text: found.text });
    return true;
  };
}
