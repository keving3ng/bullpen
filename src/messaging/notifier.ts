import type { DatabaseSync } from 'node:sqlite';
import type { TurnOrigin } from '../leon/turn-context.js';
import { bandAt, localParts } from '../scheduler/schedule.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { plainMessage, plainRefs } from './plain-refs.js';
import { isSendFailure } from './send-failure.js';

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

/** `queued`: Telegram kept failing after its retries; the notice is kept and resent once Telegram recovers (BULLPEN-55). */
export type NotifyResult = 'sent' | 'deduped' | 'held' | 'queued';

export interface SendOptions {
  /** Telegram `disable_notification`. */
  silent: boolean;
  buttons?: NoticeButton[];
  /** Lay the text out for a phone. Only Leon-written kinds: approvals, briefs and command replies go out exactly as code wrote them. */
  layout?: boolean;
  /** Telegram `link_preview_options.is_disabled`. */
  noLinkPreview?: boolean;
  /** Leading bubbles already delivered by an earlier, partly failed send of the same text: not sent again. */
  skipChunks?: number;
  /** One try, no backoff (resends of queued notices: the next resend is the retry). */
  noRetry?: boolean;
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
  /**
   * BULLPEN-55: resends queued notices, oldest first, stopping at the first one Telegram still refuses.
   * Serialised with `notify`. Returns how many are still queued.
   */
  resendPending(): Promise<number>;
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
/** BULLPEN-55: at most this many notices wait for Telegram; past it a failed send throws as before. */
export const MAX_PENDING_NOTICES = 100;
/** BULLPEN-55: how often queued notices are resent while any wait. */
export const PENDING_RESEND_INTERVAL_MS = 60_000;

/** What a queued notice needs to be resent exactly as first sent (silence is decided again at resend time). */
interface PendingSend {
  layout: boolean;
  buttons?: NoticeButton[];
  noLinkPreview?: boolean;
  deliveredChunks: number;
}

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

/**
 * BULLPEN-79: labels in plain words too. When two would then read the same ("Revert" twice), each label
 * gets its option number, so Kevin can still tell them apart (an empty one is just "Option N"). A tap carries the
 * button's data (the option's index), and Leon gets the stored option text from it, so labels never need to match.
 */
function plainLabels(buttons: NoticeButton[] | undefined): NoticeButton[] | undefined {
  if (buttons === undefined) return undefined;
  const plain = buttons.map((button) => ({ ...button, label: plainRefs(button.label).trim() }));
  if (plain.every((button) => button.label !== '') && new Set(plain.map((button) => button.label)).size === plain.length) return plain;
  // A label that was only a hash is empty now, and Telegram refuses an empty button.
  return plain.map((button, index) => ({ ...button, label: button.label === '' ? `Option ${index + 1}` : `${button.label} (option ${index + 1})` }));
}

async function notifyNow(deps: NotifierDeps, original: Notice): Promise<NotifyResult> {
  // BULLPEN-79: no file names, paths or commit hashes reach Kevin, whoever wrote the text.
  const redacted = deps.redactor.redact(original.text);
  const text = plainMessage(redacted);
  const silent = bandAt(deps.now(), deps.tz) === 'overnight';
  // Deduped kinds always carry a ref: the caller's, else the redacted text before plainRefs, so notices that differ only in a file still differ.
  const notice: Notice = isCapped(original.kind) ? { ...original, ref: original.ref ?? redacted } : original;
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
  // Labels are redacted and put in plain words like the text.
  const buttons = plainLabels(original.buttons?.map((button) => ({ label: deps.redactor.redact(button.label), data: button.data })));
  const pending: PendingSend = { layout: PHONE_LAYOUT_KINDS.includes(notice.kind), deliveredChunks: 0 };
  if (buttons !== undefined) pending.buttons = buttons;
  if (original.noLinkPreview === true) pending.noLinkPreview = true;
  // A notice whose stored text differs from the sent text (a secret link) can never be resent, so it is never queued.
  const queueable = original.storedText === undefined;
  // Order is kept: while older notices wait for Telegram, a new one waits behind them.
  if (queueable && pendingCount(deps) > 0) {
    await resendPendingNow(deps);
    const waiting = pendingCount(deps);
    if (waiting >= MAX_PENDING_NOTICES) throw new Error(`notice not sent: ${waiting} notices already wait for Telegram`);
    if (waiting > 0) return queueNotice(deps, notice, text, pending, silent);
  }
  try {
    await deps.send(text, sendOptionsFor(pending, silent));
  } catch (cause) {
    // A permanent failure throws before anything is recorded, so a retry is not treated as a duplicate.
    if (!queueable || !isSendFailure(cause) || !cause.retryable || pendingCount(deps) >= MAX_PENDING_NOTICES) throw cause;
    return queueNotice(deps, notice, text, { ...pending, deliveredChunks: cause.deliveredChunks }, silent);
  }
  record(deps, notice, original.storedText ?? text, { sent: true, held: false });
  logNotice(deps, notice, 'sent', silent);
  return 'sent';
}

function sendOptionsFor(pending: PendingSend, silent: boolean, noRetry = false): SendOptions {
  const options: SendOptions = { silent, layout: pending.layout };
  if (noRetry) options.noRetry = true;
  if (pending.buttons !== undefined) options.buttons = pending.buttons;
  if (pending.noLinkPreview === true) options.noLinkPreview = true;
  if (pending.deliveredChunks > 0) options.skipChunks = pending.deliveredChunks;
  return options;
}

function pendingCount(deps: NotifierDeps): number {
  const row = deps.db.prepare('SELECT COUNT(*) AS n FROM notices WHERE pending_send IS NOT NULL').get();
  return Number(row?.['n'] ?? 0);
}

/** Kept with sent = 0 and its send state, so a duplicate check sees it and `resendPending` delivers it later. */
function queueNotice(deps: NotifierDeps, notice: Notice, text: string, pending: PendingSend, silent: boolean): NotifyResult {
  deps.db
    .prepare('INSERT INTO notices (ts, kind, ref, sent, held, text, pending_send) VALUES (?, ?, ?, 0, 0, ?, ?)')
    .run(deps.now().toISOString(), notice.kind, notice.ref ?? null, text, JSON.stringify(pending));
  logNotice(deps, notice, 'queued', silent);
  return 'queued';
}

function parsePending(raw: unknown): PendingSend | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return undefined;
    const record = value as Record<string, unknown>;
    const pending: PendingSend = {
      layout: record['layout'] === true,
      deliveredChunks: typeof record['deliveredChunks'] === 'number' ? record['deliveredChunks'] : 0,
    };
    if (Array.isArray(record['buttons'])) pending.buttons = record['buttons'] as NoticeButton[];
    if (record['noLinkPreview'] === true) pending.noLinkPreview = true;
    return pending;
  } catch {
    return undefined;
  }
}

/** Deleted, as a permanent failure of a fresh send records nothing: the row must not dedupe a later notice with its ref. */
function dropPending(deps: NotifierDeps, id: number, notice: Notice, message: string): void {
  deps.db.prepare('DELETE FROM notices WHERE id = ?').run(id);
  appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'error', payload: { stage: 'notice_resend', kind: notice.kind, ref: notice.ref ?? null, message } });
}

/**
 * Oldest first, one try each without backoff (so a new notice waiting behind them is held up by one try at most);
 * stops at the first retryable failure so order is kept. A permanent failure drops that notice.
 */
async function resendPendingNow(deps: NotifierDeps): Promise<number> {
  const rows = deps.db.prepare('SELECT id, kind, ref, text, pending_send FROM notices WHERE pending_send IS NOT NULL ORDER BY id').all();
  for (const row of rows) {
    const id = Number(row['id']);
    const notice = toNotice(row);
    const pending = parsePending(row['pending_send']);
    if (pending === undefined) {
      dropPending(deps, id, notice, 'unreadable pending send state');
      continue;
    }
    // The daily cap applies when the notice is finally sent: past it, the notice is held for the brief like any other.
    if (isCapped(notice.kind) && alertsSentToday(deps) >= MAX_ALERTS_PER_LOCAL_DAY) {
      deps.db.prepare('UPDATE notices SET pending_send = NULL, held = 1 WHERE id = ?').run(id);
      logNotice(deps, notice, 'held', bandAt(deps.now(), deps.tz) === 'overnight');
      continue;
    }
    const silent = bandAt(deps.now(), deps.tz) === 'overnight';
    try {
      await deps.send(notice.text, sendOptionsFor(pending, silent, true));
    } catch (cause) {
      if (isSendFailure(cause) && cause.retryable) {
        const progress: PendingSend = { ...pending, deliveredChunks: Math.max(pending.deliveredChunks, cause.deliveredChunks) };
        deps.db.prepare('UPDATE notices SET pending_send = ? WHERE id = ?').run(JSON.stringify(progress), id);
        break;
      }
      dropPending(deps, id, notice, cause instanceof Error ? cause.message : String(cause));
      continue;
    }
    // Delivered: from now on it counts like any sent notice (daily cap, status preface), at its delivery time.
    deps.db.prepare('UPDATE notices SET sent = 1, pending_send = NULL, ts = ? WHERE id = ?').run(deps.now().toISOString(), id);
    logNotice(deps, notice, 'sent', silent);
  }
  return pendingCount(deps);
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
 * The only door to Telegram. Every message passes through `notify`: text is redacted and stripped of file names,
 * paths and commit hashes (plainRefs), `exception`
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
    resendPending() {
      const result = queue.then(() => resendPendingNow(deps));
      queue = result.catch(() => undefined);
      return result;
    },
  };
}

/**
 * BULLPEN-55: every `intervalMs` until `signal` aborts, resends queued notices (a no-op when none wait).
 * Never throws: a failure is passed to `onError`.
 */
export async function runPendingResend(notifier: Pick<Notifier, 'resendPending'>, signal: AbortSignal, onError: (error: unknown) => void, intervalMs = PENDING_RESEND_INTERVAL_MS): Promise<void> {
  while (!signal.aborted) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, intervalMs);
      function done(): void {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    });
    if (signal.aborted) return;
    try {
      await notifier.resendPending();
    } catch (error) {
      try {
        onError(error);
      } catch {
        // Recording must not throw (the DB may be closed at shutdown).
      }
    }
  }
}

/**
 * Sends a Leon turn's reply to Kevin. Only a turn Kevin started on Telegram has a voice: replies of
 * heartbeat, job and system turns are never sent (they speak through notify_kevin or code-sent notices).
 */
export async function deliverTurnReply(notifier: Pick<Notifier, 'notify'>, origin: TurnOrigin, reply: string): Promise<void> {
  if (origin.kind !== 'kevin_telegram') return;
  await notifier.notify({ kind: 'conversation_reply', text: reply });
}
