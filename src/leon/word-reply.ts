import type { DatabaseSync } from 'node:sqlite';
import { askTapped } from '../messaging/ask-buttons.js';
import { asksOrQuotes, saysCannot, ticketIds } from './kevin-words.js';

export const WORD_OFFER_MS = 30 * 60_000;
export const LEAVE_IT_OPTION = 'Leave it';
const DAY_MS = 24 * 60 * 60_000;

export type WordAction =
  | 'start'
  | 'queue'
  | 'release_blocked'
  | 'hold'
  | 'rehold'
  | 'release_hold'
  | 'hand_off'
  | 'send_brief'
  | 'close_done'
  | 'close_cancelled'
  | 'p0'
  | 'reopen'
  | 'direct_directive'
  | 'usage_target'
  | 'propose_bot'
  | 'propose_prototype'
  | 'drop_prototype';

export interface KevinWord {
  action: WordAction;
  subject: string;
}

export interface WordAsk {
  eventId: number;
  kind: 'ask' | 'start_offer';
  word: KevinWord;
  label: string;
  tickets: readonly string[];
  askedAt: string;
}

function wordAskFrom(row: Record<string, unknown>): WordAsk | undefined {
  const payload = JSON.parse(String(row['payload'])) as { word?: KevinWord; label?: string; tickets?: string[] };
  if (payload.word === undefined || payload.label === undefined) return undefined;
  const kind = row['kind'] === 'start_offer' ? 'start_offer' : 'ask';
  return { eventId: Number(row['id']), kind, word: payload.word, label: payload.label, tickets: payload.tickets ?? [], askedAt: String(row['ts']) };
}

export function isWithinOfferWindow(shownIso: string, now: Date): boolean {
  return now.getTime() - Date.parse(shownIso) <= WORD_OFFER_MS;
}

export function wordAskOf(db: DatabaseSync, eventId: number): WordAsk | undefined {
  const row = db.prepare("SELECT id, ts, kind, payload FROM events WHERE id = ? AND kind IN ('ask', 'start_offer')").get(eventId);
  return row === undefined ? undefined : wordAskFrom(row);
}

function shownAt(db: DatabaseSync, eventId: number, messageId?: number): string | undefined {
  const notice = db.prepare('SELECT MAX(ts) AS ts FROM notices WHERE sent = 1 AND (ref = ? OR (message_id = ? AND topic IS NULL))').get(`ask:${eventId}`, messageId ?? null);
  if (typeof notice?.['ts'] === 'string') return notice['ts'];
  const event = db.prepare('SELECT ts FROM events WHERE id = ?').get(eventId);
  return event === undefined ? undefined : String(event['ts']);
}

function isRecent(db: DatabaseSync, eventId: number, now: Date, messageId?: number): boolean {
  const shown = shownAt(db, eventId, messageId);
  return shown === undefined || isWithinOfferWindow(shown, now);
}

export function wordAsksToday(db: DatabaseSync, now: Date): WordAsk[] {
  const since = new Date(now.getTime() - DAY_MS).toISOString();
  const rows = db.prepare("SELECT id, ts, kind, payload FROM events WHERE kind IN ('ask', 'start_offer') AND ts >= ? AND json_extract(payload, '$.word') IS NOT NULL ORDER BY id DESC").all(since);
  return rows.flatMap((row) => wordAskFrom(row) ?? []).filter((ask) => isRecent(db, ask.eventId, now));
}

export function openWordAsks(db: DatabaseSync, now: Date): WordAsk[] {
  return wordAsksToday(db, now).filter((ask) => !askTapped(db, ask.eventId));
}

export function saidLeaveIt(db: DatabaseSync, eventId: number): boolean {
  return db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'answer' AND json_extract(payload, '$.askEventId') = ? AND json_extract(payload, '$.optionIndex') = 1 LIMIT 1").get(eventId) !== undefined;
}

export function isOldTap(db: DatabaseSync, eventId: number, now: Date, messageId: number | undefined): boolean {
  return !isRecent(db, eventId, now, messageId);
}

const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/gi;
const TICKET_TOKEN = '#ticket';
const YES_LEAD = /^(?:yes|yep|yeah|ok|okay|sure)(?: |$)/;

function replyWords(text: string): string {
  return text.replace(TICKET_ID, TICKET_TOKEN).toLowerCase().replace(/[\s,:.!]+/g, ' ').replace(/ please$/, '').trim().replace(/ please$/, '');
}

function saysLabel(words: string, label: string): boolean {
  const pattern = replyWords(label).replaceAll(` ${TICKET_TOKEN}`, `(?: (?:it|that|this|${TICKET_TOKEN}))?`);
  return new RegExp(`^(?:please )?${pattern}$`).test(words);
}

function newestAsk(db: DatabaseSync): number {
  const row = db.prepare("SELECT MAX(id) AS id FROM events WHERE (kind = 'ask' AND json_extract(payload, '$.deferred') IS NOT 1) OR kind = 'start_offer' OR (kind = 'message' AND actor IN ('kevin', 'system'))").get();
  return Number(row?.['id'] ?? 0);
}

function wasSent(db: DatabaseSync, eventId: number): boolean {
  return db.prepare("SELECT 1 AS hit FROM notices WHERE ref = ? AND sent = 1 LIMIT 1").get(`ask:${eventId}`) !== undefined;
}

export function wordReply(db: DatabaseSync, text: string, now: Date): { eventId: number; optionIndex: number } | undefined {
  if (asksOrQuotes(text) || saysCannot(text)) return undefined;
  const words = replyWords(text);
  const yes = YES_LEAD.test(words);
  const rest = words.replace(YES_LEAD, '');
  const named = [...ticketIds(text)];
  if (!yes && named.length > 0) return undefined;
  const latest = newestAsk(db);
  const matches = openWordAsks(db, now).filter((ask) => {
    if (!named.every((id) => ask.tickets.includes(id)) || !wasSent(db, ask.eventId)) return false;
    if (named.length === 0 && ask.eventId !== latest) return false;
    return saysLabel(rest, ask.label);
  });
  const [match, other] = matches;
  return match === undefined || other !== undefined ? undefined : { eventId: match.eventId, optionIndex: 0 };
}
