import type { DatabaseSync } from 'node:sqlite';
import type { TurnOrigin } from '../leon/turn-context.js';
import { bandAt, localParts } from '../scheduler/schedule.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { plainMessage, plainRefs } from './plain-refs.js';
import { isSendFailure } from './send-failure.js';
import { reportSafely, SerialQueue } from '../async.js';
import { withdrawQuestion, enqueue, handleQueueTap, isDecisionKind, isLogKind, logEntry, markShown, mustQueue, refreshSummary, settleOpen } from './decision-queue.js';
import type { QueueHost, QueueItemInput } from './decision-queue.js';
import { isEmergency } from './emergencies.js';
import { ownerTicketFor } from './log-owner.js';
import type { LogOwnerDeps } from './log-owner.js';
import { asksKevin } from './message-catalog.js';
import type { MessageId } from './message-catalog.js';

export type NoticeKind =
  | 'conversation_reply' | 'command_reply' | 'brief' | 'digest' | 'exception' | 'prototype_news'
  | 'rule_fired' | 'question' | 'approval_request' | 'job_report';

export interface NoticeButton {
  label: string;
  data: string;
}

/**
 * BULLPEN-53: what a deduped notice is about. The notifier builds its ref from the kind plus this, so the same thing
 * reported twice (in other words, or with the tickets in another order) is one notice. `cause` names a condition that
 * is not about particular tickets (the dispatch cap, an outside service down) and wins over `tickets`; `subject` narrows it
 * (which service).
 */
export interface NoticeAbout {
  tickets?: readonly string[];
  cause?: string;
  subject?: string;
}

/** BULLPEN-101: a ticket a notice is about, for the header line at the top of the message. */
export interface TicketHeading {
  id: string;
  /** The ticket's title; undefined or empty when it could not be read: the header is then the code alone. */
  title?: string | undefined;
}

export interface Notice {
  kind: NoticeKind;
  text: string;
  /** BULLPEN-101: the tickets this notice is about. Code puts `CODE · title` (one entry per ticket, joined by `; `) on the first line. */
  tickets?: readonly TicketHeading[];
  /** Code-chosen ref. Ignored when `about` is set: the ref is then built from it (noticeRef). */
  ref?: string;
  about?: NoticeAbout;
  /** Inline buttons under the message (ask_kevin options). */
  buttons?: NoticeButton[];
  /** Saved in `notices.text` instead of `text`, for text that carries a secret. `text` is still sent. */
  storedText?: string;
  /** Send with Telegram link previews off. */
  noLinkPreview?: boolean;
  /**
   * BULLPEN-122: the project (or GENERAL_TOPIC) whose topic in Leon's group gets this notice. Sent to Kevin's private
   * chat when no group is set up (topicReady). BULLPEN-193: a question there is edited like one in his private chat.
   */
  topic?: string;
  /**
   * BULLPEN-221: only ever goes to `topic`, never to Kevin's private chat. With no such topic nothing is sent (result
   * `no_topic`); a failed send throws and is not queued. The caller tries again later.
   */
  topicOnly?: boolean;
  /**
   * BULLPEN-193: the ref of Kevin's open question this one asks again (same ticket and topic). When that message can
   * still be edited, it is updated in place with this text and these buttons (result `updated`); otherwise sent as usual.
   */
  replacesRef?: string;
  /**
   * BULLPEN-174: what decision a question is about, so phrasings of one decision collapse into one item in Kevin's
   * decision queue (the newest kept): its tickets, and the decision's own short name when the asker gave one.
   */
  decision?: { tickets?: readonly string[]; key?: string };
  /**
   * BULLPEN-174: goes out now even when Kevin's decision queue holds it back: `urgent` (a P0 or something broken now;
   * it also rings overnight), `conversation` (asked while Kevin is talking to Leon), `with_pictures` (its pictures were
   * just sent).
   */
  bypassQueue?: 'urgent' | 'conversation' | 'with_pictures';
  message?: MessageId;
}

/** BULLPEN-122: the group's General topic, for replies to what Kevin wrote there. */
export const GENERAL_TOPIC = '#general';

/** BULLPEN-221: the group's topic for Boardroom Asks. The "#" keeps it apart from a project named boardroom. */
export const BOARDROOM_TOPIC = '#boardroom';

/**
 * BULLPEN-100: what `editByRef` did with one message: `edited`; left alone because Kevin answered it (`answered`) or it is
 * past Telegram's 48 h edit window (`too_old`); or the edit `failed` (logged; never retried).
 */
export type EditResult = 'edited' | 'answered' | 'too_old' | 'failed';

/** `queued`: Telegram kept failing after its retries; the notice is kept and resent once Telegram recovers (BULLPEN-55). */
/** `no_topic`: a `topicOnly` notice whose topic is not available; nothing was sent (BULLPEN-221). */
/** `updated`: the open question named by `replacesRef` was edited in place; nothing new was sent (BULLPEN-193). */
export type NotifyResult = 'sent' | 'deduped' | 'held' | 'queued' | 'waiting' | 'updated' | 'logged' | 'no_topic';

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
  /** BULLPEN-122: the group topic to send to (already checked by topicReady). */
  topic?: string;
}

/** Notice kinds whose text Leon writes. Only these get the phone layout. */
export const PHONE_LAYOUT_KINDS: readonly NoticeKind[] = ['conversation_reply', 'question', 'exception', 'prototype_news'];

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
  /**
   * BULLPEN-100: Kevin tapped a button on this message: it counts as answered, so it is never edited (his choice stays
   * as he made it).
   */
  markAnswered(messageId: number): void;
  /**
   * BULLPEN-100: edits in place every sent one-bubble notice with this ref that Bullpen still tracks: its text becomes
   * `update(text as sent)` and its buttons are removed. A message Kevin answered, or one sent more than 48 h ago
   * (Telegram refuses older edits), is left alone and nothing is sent. Each message is edited at most once.
   */
  editByRef(ref: string, update: (sentText: string) => string): Promise<EditResult[]>;
  /**
   * BULLPEN-174: a tap on the decision queue's own buttons (Ready, Notices): shows the next item and redraws the
   * summary. False for any other button.
   */
  queueTap(data: string, messageId: number): Promise<boolean>;
  /** BULLPEN-174: Kevin wrote in his private chat: an open queued question without buttons counts as answered. */
  kevinWrote(): void;
  /**
   * BULLPEN-183: shows `text` and `buttons` in place of one of Bullpen's messages in Kevin's private chat (the next step of
   * a question series). Redacted and in plain words like a send. When the edit fails, the text is sent as a new message
   * and then the old one is deleted (best effort); a failed send throws and leaves the old message as it was. Returns the id of the message that now shows it (undefined if unknown).
   */
  replace(messageId: number, text: string, buttons: readonly NoticeButton[]): Promise<number | undefined>;
}

export interface NotifierDeps {
  db: DatabaseSync;
  redactor: Redactor;
  tz: string;
  now: () => Date;
  /** Returns the message_id of each bubble delivered (BULLPEN-100); a send that returns none is simply never editable. */
  send: (text: string, opts: SendOptions) => Promise<readonly number[] | void>;
  /** BULLPEN-100: editMessageText, with no buttons unless given (BULLPEN-174: the queue summary's). Absent: nothing is ever edited. */
  edit?: (messageId: number, text: string, opts: { layout: boolean; buttons?: NoticeButton[]; topic?: string }) => Promise<void>;
  /** BULLPEN-174: deleteMessage in Kevin's private chat (a queue summary that cannot be edited). */
  remove?: (messageId: number) => Promise<void>;
  /**
   * BULLPEN-174: Kevin's decision queue: questions and exception notices that arrive while another question is open,
   * or overnight, wait behind one self-updating summary message. Off: every notice goes out as before.
   */
  decisionQueue?: boolean;
  /**
   * BULLPEN-122: true when a notice for this topic can go to Leon's group (the group is set up and the topic exists or
   * was just created). Absent, false or throwing: the notice goes to Kevin's private chat.
   */
  topicReady?: (topic: string) => Promise<boolean>;
  /** BULLPEN-122: a send to this topic failed because the topic is gone: forget it (the next use creates a new one). */
  topicGone?: (topic: string, error: unknown) => boolean;
  logOwner?: LogOwnerDeps;
}

/** An exception with the same ref is sent once per this window. */
const EXCEPTION_DEDUPE_MS = 24 * 60 * 60 * 1000;
/** Local-day cap on `exception` plus `rule_fired` notices sent; the excess is held for the next brief. */
export const MAX_ALERTS_PER_LOCAL_DAY = 6;
/** Rows older than this cannot belong to the current local day, whatever the zone offset. */
const DAY_LOOKBACK_MS = 48 * 60 * 60 * 1000;
/** BULLPEN-100: Telegram does not edit a message older than 48 h. */
export const EDIT_WINDOW_MS = 48 * 60 * 60 * 1000;
const MAX_EDIT_LENGTH = 4096;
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
  topic?: string;
  deliveredChunks: number;
}

function keyPart(text: string): string {
  // Letters and digits of any script, so a non-ASCII subject is not emptied (which would merge distinct subjects).
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');
}

/**
 * BULLPEN-53: the dedupe ref of a notice about `about`: `<kind>:cause:<cause>[:<subject>]`, else
 * `<kind>:tickets:<ids upper-cased, unique, sorted>`. Undefined when it names neither.
 */
export function noticeRef(kind: NoticeKind, about: NoticeAbout): string | undefined {
  const cause = keyPart(about.cause ?? '');
  if (cause !== '') {
    const subject = keyPart(about.subject ?? '');
    return subject === '' ? `${kind}:cause:${cause}` : `${kind}:cause:${cause}:${subject}`;
  }
  const tickets = [...new Set((about.tickets ?? []).map((id) => id.trim().toUpperCase()).filter((id) => id !== ''))].sort();
  return tickets.length === 0 ? undefined : `${kind}:tickets:${tickets.join(',')}`;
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

/** BULLPEN-100: only a notice delivered whole as one bubble can be edited (an edit would replace one bubble of several). */
function singleMessageId(ids: readonly number[] | void): number | null {
  return ids !== undefined && ids.length === 1 && ids[0] !== undefined ? ids[0] : null;
}

function record(deps: NotifierDeps, notice: Notice, text: string, outcome: { sent: boolean; held: boolean; messageId?: number | null; topic?: string | undefined }): void {
  deps.db
    .prepare('INSERT INTO notices (ts, kind, ref, sent, held, text, message_id, topic) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(deps.now().toISOString(), notice.kind, notice.ref ?? null, outcome.sent ? 1 : 0, outcome.held ? 1 : 0, text, outcome.messageId ?? null, outcome.topic ?? null);
}

/** BULLPEN-122: the topic a notice goes to, or undefined for Kevin's private chat. Never throws. */
async function resolvedTopic(deps: NotifierDeps, topic: string | undefined): Promise<string | undefined> {
  if (topic === undefined || deps.topicReady === undefined) return undefined;
  try {
    return (await deps.topicReady(topic)) ? topic : undefined;
  } catch (cause) {
    appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'warn', payload: { stage: 'notice_topic', topic, message: cause instanceof Error ? cause.message : String(cause) } });
    return undefined;
  }
}

/**
 * BULLPEN-122: the ask event a group-topic message of Bullpen's asked, when `messageId` is the question sent there
 * (its notice ref is ask:<id>). Undefined for any other message.
 */
export function askOfTopicMessage(db: DatabaseSync, topic: string, messageId: number): number | undefined {
  const row = db.prepare("SELECT ref FROM notices WHERE topic = ? AND message_id = ? AND sent = 1 AND ref LIKE 'ask:%' ORDER BY id DESC LIMIT 1").get(topic, messageId);
  const match = /^ask:(\d+)$/.exec(String(row?.['ref'] ?? ''));
  return match === null ? undefined : Number(match[1]);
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

const HEADING_TITLE_MAX_CHARS = 80;
const HEADING_SEPARATOR = ' \u00b7 ';

function headingEntry(heading: TicketHeading): string {
  const id = heading.id.trim().toUpperCase();
  const title = (heading.title ?? '').replace(/\s+/g, ' ').trim();
  if (title === '') return id;
  return `${id}${HEADING_SEPARATOR}${title.length > HEADING_TITLE_MAX_CHARS ? `${title.slice(0, HEADING_TITLE_MAX_CHARS - 1)}\u2026` : title}`;
}

/**
 * BULLPEN-101: `text` under a first line naming the tickets it is about ("BULLPEN-89 \u00b7 Open page at home"), so Kevin
 * sees at a glance what a message covers. Text that already starts with that line is left alone (a resend or an edit).
 */
export function withTicketHeading(text: string, tickets: readonly TicketHeading[] | undefined): string {
  const entries = (tickets ?? []).filter((heading) => heading.id.trim() !== '').map(headingEntry);
  if (entries.length === 0) return text;
  const line = entries.join('; ');
  return text.startsWith(`${line}\n`) ? text : `${line}\n\n${text}`;
}

async function notifyNow(deps: NotifierDeps, sent: Notice): Promise<NotifyResult> {
  const original: Notice = asksKevin(sent.message) && isLogKind(sent.kind) ? { ...sent, kind: 'question' } : sent;
  // BULLPEN-79: no file names, paths or commit hashes reach Kevin, whoever wrote the text.
  const redacted = deps.redactor.redact(withTicketHeading(original.text, original.tickets));
  const text = plainMessage(redacted);
  const overnight = bandAt(deps.now(), deps.tz) === 'overnight';
  // Deduped kinds always carry a ref: the caller's, else the redacted text before plainRefs, so notices that differ only in a file still differ.
  // BULLPEN-53: a notice that says what it is about gets its ref from that, never from the caller.
  const derived = original.about === undefined ? original.ref : noticeRef(original.kind, original.about);
  const notice: Notice = isCapped(original.kind) ? { ...original, ref: derived ?? redacted } : { ...original, ...(derived === undefined ? {} : { ref: derived }) };
  // An emergency rings whether or not the decision queue is on; only the queue's own routing depends on it.
  const emergency = isEmergency(notice.ref);
  const logged = deps.decisionQueue === true && isLogKind(notice.kind) && !emergency;
  // Only an emergency rings overnight (a dispatch-holding stop: disk, Keg, memory, Workbench or GitHub, or its recovery: refs built in code).
  // A question marked urgent by Leon, or a P0, is sent ahead of the queue but stays silent overnight.
  const silent = overnight && !emergency;
  // Labels are redacted and put in plain words like the text.
  const buttons = plainLabels(original.buttons?.map((button) => ({ label: deps.redactor.redact(button.label), data: button.data })));
  if (original.replacesRef !== undefined && await updateInPlace(deps, original.replacesRef, notice, text, buttons ?? [])) {
    logNotice(deps, notice, 'updated', silent);
    return 'updated';
  }
  if (isCapped(notice.kind) && notice.ref !== undefined) {
    if (isDuplicate(deps, notice.kind, notice.ref)) {
      logNotice(deps, notice, 'deduped', silent);
      return 'deduped';
    }
    if (!logged && !emergency && alertsSentToday(deps) >= MAX_ALERTS_PER_LOCAL_DAY) {
      record(deps, notice, text, { sent: false, held: true });
      logNotice(deps, notice, 'held', silent);
      return 'held';
    }
  }
  const pending: PendingSend = { layout: PHONE_LAYOUT_KINDS.includes(notice.kind), deliveredChunks: 0 };
  if (buttons !== undefined) pending.buttons = buttons;
  if (original.noLinkPreview === true) pending.noLinkPreview = true;
  const queueItem = queueItemOf(deps, notice, original, text, pending);
  if (logged && queueItem !== undefined) {
    record(deps, notice, text, { sent: false, held: false });
    const result = await logEntry(queueHost(deps), await withLogOwner(deps, notice, original.topic, queueItem));
    logNotice(deps, notice, result, silent);
    return result;
  }
  if (queueItem !== undefined && isDecisionKind(queueItem.kind) && mustQueue(queueHost(deps))) {
    const result = await enqueue(queueHost(deps), queueItem);
    if (result === 'waiting') record(deps, notice, text, { sent: false, held: false });
    logNotice(deps, notice, result, silent);
    return result;
  }
  const topic = await resolvedTopic(deps, original.topic);
  if (topic !== undefined) pending.topic = topic;
  else if (original.topicOnly === true) {
    logNotice(deps, notice, 'no_topic', silent);
    return 'no_topic';
  }
  // A notice whose stored text differs from the sent text (a secret link) can never be resent, so it is never queued.
  // Nor is a topic-only one: a resend falls back to Kevin's private chat.
  const queueable = original.storedText === undefined && original.topicOnly !== true;
  // Order is kept: while older notices wait for Telegram, a new one waits behind them. An emergency is not held behind them.
  if (queueable && !emergency && pendingCount(deps) > 0) {
    await resendPendingNow(deps);
    const waiting = pendingCount(deps);
    if (waiting >= MAX_PENDING_NOTICES) throw new Error(`notice not sent: ${waiting} notices already wait for Telegram`);
    if (waiting > 0) return queueNotice(deps, notice, text, pending, silent);
  }
  let messageIds: readonly number[] | void;
  try {
    messageIds = await sendOrFallBack(deps, text, pending, silent, { topicOnly: original.topicOnly === true });
  } catch (cause) {
    // A permanent failure throws before anything is recorded, so a retry is not treated as a duplicate.
    if (!queueable || !isSendFailure(cause) || !cause.retryable || pendingCount(deps) >= MAX_PENDING_NOTICES) throw cause;
    return queueNotice(deps, notice, text, { ...pending, deliveredChunks: cause.deliveredChunks }, silent);
  }
  // A notice whose stored text differs from what Kevin saw (a secret link) is never edited: the edit would show the stored text.
  const messageId = original.storedText === undefined ? singleMessageId(messageIds) : null;
  record(deps, notice, original.storedText ?? text, { sent: true, held: false, messageId, topic: pending.topic });
  // BULLPEN-174: a question sent straight to Kevin's chat is open: the next one waits in the queue behind it.
  if (queueItem !== undefined && isDecisionKind(queueItem.kind) && pending.topic === undefined && messageId !== null) markShown(queueHost(deps), queueItem, messageId);
  logNotice(deps, notice, 'sent', silent);
  return 'sent';
}

/**
 * BULLPEN-193: edits Kevin's open, unanswered message `oldRef` (private chat or topic, inside the 48 h window) to the new
 * text and buttons, and moves its notice row and decision-queue item over to the new ref. False when there is no such
 * message or the edit fails (logged): the caller then sends as usual.
 */
async function updateInPlace(deps: NotifierDeps, oldRef: string, notice: Notice, text: string, buttons: NoticeButton[]): Promise<boolean> {
  const since = new Date(deps.now().getTime() - EDIT_WINDOW_MS).toISOString();
  const row = deps.db
    .prepare('SELECT id, kind, message_id, topic FROM notices WHERE ref = ? AND sent = 1 AND message_id IS NOT NULL AND settled IS NULL AND ts >= ? ORDER BY id DESC LIMIT 1')
    .get(oldRef, since);
  if (row === undefined || deps.edit === undefined || notice.storedText !== undefined) return false;
  const topic = row['topic'] === null ? undefined : String(row['topic']);
  try {
    if (text.length > MAX_EDIT_LENGTH) throw new Error('edited text too long');
    await deps.edit(Number(row['message_id']), text, { layout: PHONE_LAYOUT_KINDS.includes(notice.kind), buttons, ...(topic === undefined ? {} : { topic }) });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    // Telegram refuses an edit that changes nothing: the message already asks exactly this.
    if (!/not modified/i.test(message)) {
      appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'warn', payload: { stage: 'notice_update', ref: oldRef, message } });
      return false;
    }
  }
  const newRef = notice.ref ?? oldRef;
  deps.db.prepare('UPDATE notices SET ref = ?, text = ?, ts = ? WHERE id = ?').run(newRef, text, deps.now().toISOString(), Number(row['id']));
  const send = JSON.stringify({ layout: PHONE_LAYOUT_KINDS.includes(notice.kind), ...(buttons.length > 0 ? { buttons } : {}) });
  deps.db.prepare("UPDATE decision_queue SET ref = ?, text = ?, send_state = ? WHERE ref = ? AND state IN ('shown', 'waiting')").run(newRef, text, send, oldRef);
  appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'notice_edit', payload: { ref: newRef, replaces: oldRef } });
  return true;
}

async function withLogOwner(deps: NotifierDeps, notice: Notice, topic: string | undefined, item: QueueItemInput): Promise<QueueItemInput> {
  if (notice.kind !== 'exception' || item.tickets.length > 0 || deps.logOwner === undefined || notice.ref === undefined) return item;
  const problem = { ref: notice.ref, topic: topic === GENERAL_TOPIC ? undefined : topic, text: item.text, at: deps.now().toISOString() };
  try {
    const ticket = await ownerTicketFor(deps.logOwner, deps.db, problem);
    return { ...item, tickets: [ticket.trim().toUpperCase()] };
  } catch (cause) {
    appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'error', payload: { stage: 'log_owner_ticket', ref: notice.ref, message: cause instanceof Error ? cause.message : String(cause) } });
    return item;
  }
}

/** BULLPEN-174: the queue item a notice would be, or undefined when it never waits (queue off, other kinds, bypass). */
function queueItemOf(deps: NotifierDeps, notice: Notice, original: Notice, text: string, pending: PendingSend): QueueItemInput | undefined {
  if (deps.decisionQueue !== true) return undefined;
  const kind = notice.kind;
  if (!isLogKind(kind) && !isDecisionKind(kind)) return undefined;
  // A notice whose stored text differs from what was sent is never queued: the queue would keep the sent text.
  if (original.storedText !== undefined) return undefined;
  if (isDecisionKind(kind) && original.bypassQueue !== undefined) return undefined;
  const tickets = [...new Set([...(original.decision?.tickets ?? []), ...(original.about?.tickets ?? []), ...(original.tickets ?? []).map((heading) => heading.id)].map((id) => id.trim().toUpperCase()).filter((id) => id !== ''))];
  const send: QueueItemInput['send'] = { layout: pending.layout };
  if (pending.buttons !== undefined) send.buttons = pending.buttons;
  if (pending.noLinkPreview === true) send.noLinkPreview = true;
  return { kind, ref: notice.ref, text, send, tickets, decisionKey: original.decision?.key, standalone: asksKevin(original.message) };
}

/** BULLPEN-174: the decision queue's view of the notifier: Kevin's private chat, never a topic. */
function queueHost(deps: NotifierDeps): QueueHost {
  const host: QueueHost = {
    db: deps.db,
    redactor: deps.redactor,
    now: deps.now,
    tz: deps.tz,
    overnight: () => bandAt(deps.now(), deps.tz) === 'overnight',
    send: (text, opts) => {
      const options: SendOptions = { silent: opts.silent, layout: opts.layout };
      if (opts.buttons !== undefined && opts.buttons.length > 0) options.buttons = opts.buttons;
      if (opts.noLinkPreview === true) options.noLinkPreview = true;
      return deps.send(text, options);
    },
    recordSent: (kind, ref, text, messageId) => record(deps, { kind, text, ...(ref === undefined ? {} : { ref }) }, text, { sent: true, held: false, messageId }),
  };
  const edit = deps.edit;
  if (edit !== undefined) host.edit = (messageId, text, buttons) => edit(messageId, text, { layout: false, buttons });
  if (deps.remove !== undefined) host.remove = deps.remove;
  return host;
}

/**
 * BULLPEN-122: a send to a topic that is gone (Kevin deleted or closed it) forgets the topic and goes to Kevin's
 * private chat instead, so the notice is not lost. `pending.topic` is cleared to say where it went. BULLPEN-221: with
 * `topicOnly` it throws instead (the topic is still forgotten, so the next try creates a new one).
 */
async function sendOrFallBack(deps: NotifierDeps, text: string, pending: PendingSend, silent: boolean, how: { noRetry?: boolean; topicOnly?: boolean } = {}): Promise<readonly number[] | void> {
  const noRetry = how.noRetry === true;
  try {
    return await deps.send(text, sendOptionsFor(pending, silent, noRetry));
  } catch (cause) {
    const topic = pending.topic;
    if (topic === undefined || deps.topicGone?.(topic, cause) !== true || how.topicOnly === true) throw cause;
    delete pending.topic;
    appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'warn', payload: { stage: 'notice_topic_gone', topic } });
    return deps.send(text, sendOptionsFor({ ...pending, deliveredChunks: 0 }, silent, noRetry));
  }
}

function sendOptionsFor(pending: PendingSend, silent: boolean, noRetry = false): SendOptions {
  const options: SendOptions = { silent, layout: pending.layout };
  if (noRetry) options.noRetry = true;
  if (pending.buttons !== undefined) options.buttons = pending.buttons;
  if (pending.noLinkPreview === true) options.noLinkPreview = true;
  if (pending.deliveredChunks > 0) options.skipChunks = pending.deliveredChunks;
  if (pending.topic !== undefined) options.topic = pending.topic;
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
    if (typeof record['topic'] === 'string') pending.topic = record['topic'];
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

type SendAttempt = { ok: true; messageIds: readonly number[] | void } | { ok: false; cause: unknown };

async function trySend(deps: NotifierDeps, text: string, pending: PendingSend, silent: boolean): Promise<SendAttempt> {
  try {
    return { ok: true, messageIds: await sendOrFallBack(deps, text, pending, silent, { noRetry: true }) };
  } catch (cause) {
    return { ok: false, cause };
  }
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
    // An emergency is never held by the cap.
    const emergency = isEmergency(notice.ref);
    if (isCapped(notice.kind) && !emergency && alertsSentToday(deps) >= MAX_ALERTS_PER_LOCAL_DAY) {
      deps.db.prepare('UPDATE notices SET pending_send = NULL, held = 1 WHERE id = ?').run(id);
      logNotice(deps, notice, 'held', bandAt(deps.now(), deps.tz) === 'overnight');
      continue;
    }
    // Overnight only an emergency rings: a resend decides by the same rule as a first send.
    const silent = bandAt(deps.now(), deps.tz) === 'overnight' && !emergency;
    // BULLPEN-122: the group may have changed while it waited: where it goes is decided again now.
    const topic = await resolvedTopic(deps, pending.topic);
    if (topic === undefined) delete pending.topic;
    else pending.topic = topic;
    const sent = await trySend(deps, notice.text, pending, silent);
    if (!sent.ok && isSendFailure(sent.cause) && sent.cause.retryable) {
      const progress: PendingSend = { ...pending, deliveredChunks: Math.max(pending.deliveredChunks, sent.cause.deliveredChunks) };
      deps.db.prepare('UPDATE notices SET pending_send = ? WHERE id = ?').run(JSON.stringify(progress), id);
      break;
    }
    if (!sent.ok) {
      dropPending(deps, id, notice, sent.cause instanceof Error ? sent.cause.message : String(sent.cause));
      continue;
    }
    const messageIds = sent.messageIds;
    // Delivered: from now on it counts like any sent notice (daily cap, status preface), at its delivery time.
    const messageId = pending.deliveredChunks === 0 ? singleMessageId(messageIds) : null;
    deps.db.prepare('UPDATE notices SET sent = 1, pending_send = NULL, ts = ?, message_id = ?, topic = ? WHERE id = ?').run(deps.now().toISOString(), messageId, pending.topic ?? null, id);
    logNotice(deps, notice, 'sent', silent);
  }
  return pendingCount(deps);
}

function toNotice(row: Record<string, unknown>): Notice {
  const notice: Notice = { kind: String(row['kind']) as NoticeKind, text: String(row['text']) };
  if (row['ref'] !== null) notice.ref = String(row['ref']);
  return notice;
}

function markAnsweredNow(deps: NotifierDeps, messageId: number): void {
  deps.db.prepare("UPDATE notices SET settled = 'answered' WHERE message_id = ? AND sent = 1 AND topic IS NULL").run(messageId);
}

function settle(deps: NotifierDeps, id: number, settled: 'edited' | 'edit_failed'): void {
  deps.db.prepare('UPDATE notices SET settled = ? WHERE id = ?').run(settled, id);
}

async function editOne(deps: NotifierDeps, row: Record<string, unknown>, update: (sentText: string) => string): Promise<EditResult> {
  const id = Number(row['id']);
  if (row['settled'] === 'answered') return 'answered';
  if (deps.now().getTime() - Date.parse(String(row['ts'])) >= EDIT_WINDOW_MS) return 'too_old';
  const ref = String(row['ref']);
  // The same doors as a send: redacted, and no file names, paths or commit hashes.
  const text = plainMessage(deps.redactor.redact(update(String(row['text']))));
  try {
    if (deps.edit === undefined) throw new Error('editing is not available');
    if (text.length > MAX_EDIT_LENGTH) throw new Error('edited text too long');
    const topic = row['topic'] === null || row['topic'] === undefined ? {} : { topic: String(row['topic']) };
    await deps.edit(Number(row['message_id']), text, { layout: PHONE_LAYOUT_KINDS.includes(String(row['kind']) as NoticeKind), ...topic });
  } catch (cause) {
    // Never retried: a message that cannot be edited now (deleted, unchanged) will not be editable later.
    settle(deps, id, 'edit_failed');
    appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'error', payload: { stage: 'notice_edit', ref, message: cause instanceof Error ? cause.message : String(cause) } });
    return 'failed';
  }
  settle(deps, id, 'edited');
  appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'notice_edit', payload: { ref } });
  return 'edited';
}

async function editByRefNow(deps: NotifierDeps, ref: string, update: (sentText: string) => string): Promise<EditResult[]> {
  // BULLPEN-174: a waiting question Kevin never saw just leaves the queue.
  // BULLPEN-193: and one on his screen is withdrawn, so the next question no longer waits behind it.
  if (deps.decisionQueue === true && withdrawQuestion(deps.db, ref)) await refreshSummary(queueHost(deps));
  // BULLPEN-193: questions in a project topic are edited too (they were left standing before).
  const rows = deps.db
    .prepare("SELECT id, ts, kind, ref, text, message_id, settled, topic FROM notices WHERE ref = ? AND sent = 1 AND message_id IS NOT NULL AND (settled IS NULL OR settled = 'answered') ORDER BY id")
    .all(ref);
  const results: EditResult[] = [];
  for (const row of rows) results.push(await editOne(deps, row, update));
  return results;
}

async function replaceNow(deps: NotifierDeps, messageId: number, rawText: string, rawButtons: readonly NoticeButton[]): Promise<number | undefined> {
  const text = plainMessage(deps.redactor.redact(rawText));
  const buttons = plainLabels(rawButtons.map((button) => ({ label: deps.redactor.redact(button.label), data: button.data }))) ?? [];
  try {
    if (deps.edit === undefined) throw new Error('editing is not available');
    await deps.edit(messageId, text, { layout: true, buttons });
    return messageId;
  } catch (cause) {
    appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'warn', payload: { stage: 'notice_replace_edit', message: cause instanceof Error ? cause.message : String(cause) } });
  }
  // The edit failed (deleted, too old): send the step anew, and only once it is out delete the old message, so a failed
  // send leaves the old step (and its buttons) in place.
  const options: SendOptions = { silent: bandAt(deps.now(), deps.tz) === 'overnight', layout: true };
  if (buttons.length > 0) options.buttons = buttons;
  const sent = singleMessageId(await deps.send(text, options));
  try {
    await deps.remove?.(messageId);
  } catch (cause) {
    appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'warn', payload: { stage: 'notice_replace_remove', message: cause instanceof Error ? cause.message : String(cause) } });
  }
  if (sent === null) return undefined;
  // The notice and its decision-queue item now live in the new message.
  deps.db.prepare('UPDATE notices SET message_id = ? WHERE message_id = ? AND topic IS NULL').run(sent, messageId);
  deps.db.prepare("UPDATE decision_queue SET message_id = ? WHERE message_id = ? AND state = 'shown'").run(sent, messageId);
  return sent;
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
  const queue = new SerialQueue();
  // BULLPEN-174: the summary redraw after an answer runs in turn with sends; a failure is logged, and the next refresh retries.
  const refreshLater = (): void => {
    queue.run(() => refreshSummary(queueHost(deps))).catch((cause: unknown) => {
      appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'error', payload: { stage: 'decision_summary', message: cause instanceof Error ? cause.message : String(cause) } });
    });
  };
  return {
    notify(notice) {
      return queue.run(() => notifyNow(deps, notice));
    },
    takeHeld() {
      return takeHeldNotices(deps);
    },
    resendPending() {
      return queue.run(async () => {
        const waiting = await resendPendingNow(deps);
        // BULLPEN-174: a summary whose send failed is sent again here.
        if (deps.decisionQueue === true && waiting === 0) await refreshSummary(queueHost(deps));
        return waiting;
      });
    },
    markAnswered(messageId) {
      markAnsweredNow(deps, messageId);
      if (deps.decisionQueue === true && settleOpen(deps.db, { messageId })) refreshLater();
    },
    editByRef(ref, update) {
      return queue.run(() => editByRefNow(deps, ref, update));
    },
    async queueTap(data, messageId) {
      if (deps.decisionQueue !== true) return false;
      return queue.run(() => handleQueueTap(queueHost(deps), data, messageId));
    },
    kevinWrote() {
      if (deps.decisionQueue === true && settleOpen(deps.db, { typed: true })) refreshLater();
    },
    replace(messageId, text, buttons) {
      return queue.run(() => replaceNow(deps, messageId, text, buttons));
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
      reportSafely(onError, error);
    }
  }
}

/** BULLPEN-183: what Leon replies to a tap that needs no answer. Only a tapped turn may be silent: typed text always gets a reply. */
export const NO_REPLY = 'NO_REPLY';

const WORDLESS_TURN_REPLY = 'I finished that without writing a reply. Ask again if you expected one.';

function isNoReply(reply: string): boolean {
  const trimmed = reply.trim();
  return trimmed === '' || trimmed.replace(/[^A-Za-z_]/g, '') === NO_REPLY;
}

/**
 * Sends a Leon turn's reply to Kevin. Only a turn Kevin started on Telegram has a voice: replies of
 * heartbeat, job and system turns are never sent (they speak through notify_kevin or code-sent notices).
 */
export async function deliverTurnReply(notifier: Pick<Notifier, 'notify'>, origin: TurnOrigin, reply: string, spokeInTurn: boolean): Promise<void> {
  if (origin.kind !== 'kevin_telegram') return;
  if (!isNoReply(reply)) {
    await notifier.notify({ kind: 'conversation_reply', text: reply });
    return;
  }
  // BULLPEN-183: a tap is acknowledged by the edited message itself; Leon stays quiet when it needs nothing more.
  if (origin.tapped === true || spokeInTurn) return;
  await notifier.notify({ kind: 'conversation_reply', text: WORDLESS_TURN_REPLY });
}
