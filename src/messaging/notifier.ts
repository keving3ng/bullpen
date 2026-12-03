import type { DatabaseSync } from 'node:sqlite';
import type { TurnOrigin } from '../leon/turn-context.js';
import { bandAt, localParts } from '../scheduler/schedule.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

export type NoticeKind =
  | 'conversation_reply' | 'command_reply' | 'brief' | 'digest' | 'exception'
  | 'rule_fired' | 'question' | 'approval_request' | 'job_report';

export interface NoticeButton {
  label: string;
  data: string;
}

export interface Notice {
  kind: NoticeKind;
  text: string;
  ref?: string;
  /** Inline buttons under the message (ask_kevin options). */
  buttons?: NoticeButton[];
  /** Saved in `notices.text` instead of `text`, for text that carries a secret (the `/web` login link). `text` is still sent. */
  storedText?: string;
  /** Send with Telegram link previews off: a preview fetch would open (and burn) a single-use link. */
  noLinkPreview?: boolean;
}

export type NotifyResult = 'sent' | 'deduped' | 'held';

export interface SendOptions {
  /** Telegram `disable_notification`. */
  silent: boolean;
  buttons?: NoticeButton[];
  /** Lay the text out for a phone. Only Leon-written kinds: approvals, briefs and command replies go out exactly as code wrote them. */
  layout?: boolean;
  /** Telegram `link_preview_options.is_disabled`. */
  noLinkPreview?: boolean;
}

/** Notice kinds whose text Leon writes. Only these get the phone layout. */
export const PHONE_LAYOUT_KINDS: readonly NoticeKind[] = ['conversation_reply', 'question', 'exception'];

/** Notices held by the daily cap. They stay held until the caller confirms delivery with `clear`. */
export interface HeldNotices {
  notices: Notice[];
  /** Marks exactly these notices as delivered. Call it only after the brief carrying them was sent. */
  clear(): void;
}

export interface Notifier {
  notify(notice: Notice): Promise<NotifyResult>;
  /** Notices held by the daily cap and not yet cleared; the next brief reports them, then clears them. */
  takeHeld(): HeldNotices;
}

export interface NotifierDeps {
  db: DatabaseSync;
  redactor: Redactor;
  tz: string;
  now: () => Date;
  send: (text: string, opts: SendOptions) => Promise<void>;
}

/** An exception with the same ref is sent once per this window. */
const EXCEPTION_DEDUPE_MS = 24 * 60 * 60 * 1000;
/** Local-day cap on `exception` plus `rule_fired` notices sent; the excess is held for the next brief. */
export const MAX_ALERTS_PER_LOCAL_DAY = 6;
/** Rows older than this cannot belong to the current local day, whatever the zone offset. */
const DAY_LOOKBACK_MS = 48 * 60 * 60 * 1000;
const NOTIFIER_ACTOR = 'bullpen';
const CAPPED_KINDS: NoticeKind[] = ['exception', 'rule_fired'];

function isCapped(kind: NoticeKind): boolean {
  return CAPPED_KINDS.includes(kind);
}

function sameLocalDay(a: Date, b: Date, tz: string): boolean {
  const left = localParts(a, tz);
  const right = localParts(b, tz);
  return left.year === right.year && left.month === right.month && left.day === right.day;
}

/** A rule_fired notice is sent once per ref ever; an exception once per ref per 24 h. */
function isDuplicate(deps: NotifierDeps, kind: NoticeKind, ref: string): boolean {
  if (kind === 'rule_fired') {
    return deps.db.prepare('SELECT 1 FROM notices WHERE kind = ? AND ref = ? LIMIT 1').get(kind, ref) !== undefined;
  }
  const since = new Date(deps.now().getTime() - EXCEPTION_DEDUPE_MS).toISOString();
  return deps.db.prepare('SELECT 1 FROM notices WHERE kind = ? AND ref = ? AND ts >= ? LIMIT 1').get(kind, ref, since) !== undefined;
}

function alertsSentToday(deps: NotifierDeps): number {
  const now = deps.now();
  const since = new Date(now.getTime() - DAY_LOOKBACK_MS).toISOString();
  const rows = deps.db
    .prepare("SELECT ts FROM notices WHERE sent = 1 AND kind IN ('exception', 'rule_fired') AND ts >= ?")
    .all(since);
  return rows.filter((row) => sameLocalDay(new Date(String(row['ts'])), now, deps.tz)).length;
}

function record(deps: NotifierDeps, notice: Notice, text: string, outcome: { sent: boolean; held: boolean }): void {
  deps.db
    .prepare('INSERT INTO notices (ts, kind, ref, sent, held, text) VALUES (?, ?, ?, ?, ?, ?)')
    .run(deps.now().toISOString(), notice.kind, notice.ref ?? null, outcome.sent ? 1 : 0, outcome.held ? 1 : 0, text);
}

function logNotice(deps: NotifierDeps, notice: Notice, result: NotifyResult, silent: boolean): void {
  const payload = { kind: notice.kind, ref: notice.ref ?? null, result, silent };
  appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'notice', payload });
}

async function notifyNow(deps: NotifierDeps, original: Notice): Promise<NotifyResult> {
  const text = deps.redactor.redact(original.text);
  const silent = bandAt(deps.now(), deps.tz) === 'overnight';
  // Deduped kinds always carry a ref: the caller's, else the (redacted) text.
  const notice: Notice = isCapped(original.kind) ? { ...original, ref: original.ref ?? text } : original;
  if (isCapped(notice.kind) && notice.ref !== undefined) {
    if (isDuplicate(deps, notice.kind, notice.ref)) {
      logNotice(deps, notice, 'deduped', silent);
      return 'deduped';
    }
    if (alertsSentToday(deps) >= MAX_ALERTS_PER_LOCAL_DAY) {
      record(deps, notice, text, { sent: false, held: true });
      logNotice(deps, notice, 'held', silent);
      return 'held';
    }
  }
  // A failed send throws before anything is recorded, so a retry is not treated as a duplicate.
  // Labels are redacted like the text, so they match the stored (redacted) ask options.
  const buttons = original.buttons?.map((button) => ({ label: deps.redactor.redact(button.label), data: button.data }));
  const layout = PHONE_LAYOUT_KINDS.includes(notice.kind);
  const sendOptions: SendOptions = { silent, layout };
  if (buttons !== undefined) sendOptions.buttons = buttons;
  if (original.noLinkPreview === true) sendOptions.noLinkPreview = true;
  await deps.send(text, sendOptions);
  record(deps, notice, original.storedText ?? text, { sent: true, held: false });
  logNotice(deps, notice, 'sent', silent);
  return 'sent';
}

function toNotice(row: Record<string, unknown>): Notice {
  const notice: Notice = { kind: String(row['kind']) as NoticeKind, text: String(row['text']) };
  if (row['ref'] !== null) notice.ref = String(row['ref']);
  return notice;
}

function takeHeldNotices(deps: NotifierDeps): HeldNotices {
  const rows = deps.db.prepare('SELECT id, kind, ref, text FROM notices WHERE held = 1 ORDER BY id').all();
  const ids = rows.map((row) => Number(row['id']));
  return {
    notices: rows.map(toNotice),
    clear() {
      const markDelivered = deps.db.prepare('UPDATE notices SET held = 0 WHERE id = ?');
      for (const id of ids) markDelivered.run(id);
    },
  };
}

/**
 * The only door to Telegram. Every message passes through `notify`: text is redacted, `exception`
 * and `rule_fired` notices are deduped and capped, and anything sent 23:00-07:00 (BULLPEN_TZ) is silent.
 * Calls are serialised, so two notices with one ref cannot both pass the duplicate check.
 */
export function createNotifier(deps: NotifierDeps): Notifier {
  let queue: Promise<unknown> = Promise.resolve();
  return {
    notify(notice) {
      const result = queue.then(() => notifyNow(deps, notice));
      queue = result.catch(() => undefined);
      return result;
    },
    takeHeld() {
      return takeHeldNotices(deps);
    },
  };
}

/**
 * Sends a Leon turn's reply to Kevin. Only a turn Kevin started on Telegram has a voice: replies of
 * heartbeat, job and system turns are never sent (they speak through notify_kevin or code-sent notices).
 */
export async function deliverTurnReply(notifier: Pick<Notifier, 'notify'>, origin: TurnOrigin, reply: string): Promise<void> {
  if (origin.kind !== 'kevin_telegram') return;
  await notifier.notify({ kind: 'conversation_reply', text: reply });
}
