import type { DatabaseSync } from 'node:sqlite';
import type { TurnOrigin } from '../leon/turn-context.js';
import { bandAt, localParts } from '../scheduler/schedule.js';
import { appendEvent } from '../store/events.js';
import { recordCheckFiling } from '../check-filing.js';
import type { CreateTicketInput, WorkbenchTicket } from '../clients/workbench.js';
import type { Redactor } from '../store/redact.js';
import { plainMessage, plainRefs } from './plain-refs.js';
import { isSendFailure } from './send-failure.js';
import { reportSafely, SerialQueue } from '../async.js';
import { forgetRetry, triesSoFar, tryWithLimit } from '../retry-limit.js';
import type { RetryStore } from '../retry-limit.js';
import { withdrawQuestion, enqueue, handleQueueTap, isDecisionKind, isLogKind, logEntry, markShown, mustQueue, pausedWalkButtons, postDailyUpdate, postSummaryIfDue, refreshSummary, settleOpen, walkButtonsOn, walkOnFrom } from './decision-queue.js';
import type { NewsWindow, QueueHost, QueueItemInput } from './decision-queue.js';
import { isEmergency } from './emergencies.js';
import { GAVE_UP_REF, ownerTicketFor } from './log-owner.js';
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

export interface NoticeAbout {
  tickets?: readonly string[];
  cause?: string;
  subject?: string;
}

export interface TicketHeading {
  id: string;
  title?: string | undefined;
}

export interface Notice {
  fromModel?: true;
  kind: NoticeKind;
  text: string;
  tickets?: readonly TicketHeading[];
  ref?: string;
  about?: NoticeAbout;
  buttons?: NoticeButton[];
  storedText?: string;
  verbatim?: boolean;
  noLinkPreview?: boolean;
  topic?: string;
  topicOnly?: boolean;
  replacesRef?: string;
  decision?: { tickets?: readonly string[]; key?: string };
  bypassQueue?: 'urgent' | 'conversation' | 'with_pictures';
  message?: MessageId;
  news?: NewsWindow;
}

export const GENERAL_TOPIC = '#general';

export const BOARDROOM_TOPIC = '#boardroom';

export type EditResult = 'edited' | 'answered' | 'too_old' | 'failed';

export type NotifyResult = 'sent' | 'deduped' | 'held' | 'queued' | 'waiting' | 'updated' | 'logged' | 'no_topic';

export interface SendOptions {
  silent: boolean;
  buttons?: NoticeButton[];
  layout?: boolean;
  noLinkPreview?: boolean;
  skipChunks?: number;
  noRetry?: boolean;
  topic?: string;
}

export const PHONE_LAYOUT_KINDS: readonly NoticeKind[] = ['conversation_reply', 'question', 'exception', 'prototype_news'];

export interface HeldNotices {
  notices: Notice[];
  clear(): void;
}

export interface Notifier {
  notify(notice: Notice): Promise<NotifyResult>;
  takeHeld(): HeldNotices;
  resendPending(): Promise<number>;
  markAnswered(messageId: number): void;
  editByRef(ref: string, update: (sentText: string) => string): Promise<EditResult[]>;
  queueTap(data: string, messageId: number): Promise<boolean>;
  kevinWrote(): void;
  replace(messageId: number, text: string, buttons: readonly NoticeButton[]): Promise<number | undefined>;
}

export interface NotifierDeps {
  db: DatabaseSync;
  redactor: Redactor;
  tz: string;
  now: () => Date;
  send: (text: string, opts: SendOptions) => Promise<readonly number[] | void>;
  edit?: (messageId: number, text: string, opts: { layout: boolean; buttons?: NoticeButton[]; topic?: string }) => Promise<void>;
  remove?: (messageId: number) => Promise<void>;
  setButtons?: (messageId: number, buttons: NoticeButton[]) => Promise<void>;
  decisionQueue?: boolean;
  newsletter?: boolean;
  topicReady?: (topic: string) => Promise<boolean>;
  topicGone?: (topic: string, error: unknown) => boolean;
  logOwner?: LogOwnerDeps;
}

const EXCEPTION_DEDUPE_MS = 24 * 60 * 60 * 1000;
export const MAX_ALERTS_PER_LOCAL_DAY = 6;
const DAY_LOOKBACK_MS = 48 * 60 * 60 * 1000;
export const EDIT_WINDOW_MS = 48 * 60 * 60 * 1000;
const MAX_EDIT_LENGTH = 4096;
const NOTIFIER_ACTOR = 'bullpen';
const CAPPED_KINDS: NoticeKind[] = ['exception', 'rule_fired'];
export const MAX_PENDING_NOTICES = 100;
export const PENDING_RESEND_INTERVAL_MS = 60_000;
export const MAX_NOTICE_TRIES = (24 * 60 * 60 * 1000) / PENDING_RESEND_INTERVAL_MS;
export const TRIES_BEFORE_STEPPING_ASIDE = 5;
const NOTICE_GIVE_UP_AFTER_MS = 24 * 60 * 60 * 1000;
const MAX_STUCK_TRIED_PER_PASS = 3;
const MIN_TRIES_BEFORE_TIME_LIMIT = 30;
const MUST_ARRIVE_KINDS: readonly NoticeKind[] = ['approval_request', 'question'];
const GAVE_UP_HEADLINE = 'Telegram kept refusing a message, so I stopped sending it';

interface PendingSend {
  layout: boolean;
  buttons?: NoticeButton[];
  noLinkPreview?: boolean;
  topic?: string;
  deliveredChunks: number;
}

function keyPart(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');
}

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

function singleMessageId(ids: readonly number[] | void): number | null {
  return ids !== undefined && ids.length === 1 && ids[0] !== undefined ? ids[0] : null;
}

function record(deps: NotifierDeps, notice: Notice, text: string, outcome: { sent: boolean; held: boolean; messageId?: number | null; topic?: string | undefined }): void {
  deps.db
    .prepare('INSERT INTO notices (ts, kind, ref, sent, held, text, message_id, topic) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(deps.now().toISOString(), notice.kind, notice.ref ?? null, outcome.sent ? 1 : 0, outcome.held ? 1 : 0, text, outcome.messageId ?? null, outcome.topic ?? null);
}

async function resolvedTopic(deps: NotifierDeps, topic: string | undefined): Promise<string | undefined> {
  if (topic === undefined || deps.topicReady === undefined) return undefined;
  try {
    return (await deps.topicReady(topic)) ? topic : undefined;
  } catch (cause) {
    appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'warn', payload: { stage: 'notice_topic', topic, message: cause instanceof Error ? cause.message : String(cause) } });
    return undefined;
  }
}

export function askOfTopicMessage(db: DatabaseSync, topic: string, messageId: number): number | undefined {
  const row = db.prepare("SELECT ref FROM notices WHERE topic = ? AND message_id = ? AND sent = 1 AND ref LIKE 'ask:%' ORDER BY id DESC LIMIT 1").get(topic, messageId);
  const match = /^ask:(\d+)$/.exec(String(row?.['ref'] ?? ''));
  return match === null ? undefined : Number(match[1]);
}

function logNotice(deps: NotifierDeps, notice: Notice, result: NotifyResult, silent: boolean): void {
  const payload = { kind: notice.kind, ref: notice.ref ?? null, result, silent };
  appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'notice', payload });
}

function plainLabels(buttons: NoticeButton[] | undefined): NoticeButton[] | undefined {
  if (buttons === undefined) return undefined;
  const plain = buttons.map((button) => ({ ...button, label: plainRefs(button.label).trim() }));
  if (plain.every((button) => button.label !== '') && new Set(plain.map((button) => button.label)).size === plain.length) return plain;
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

export function withTicketHeading(text: string, tickets: readonly TicketHeading[] | undefined): string {
  const entries = (tickets ?? []).filter((heading) => heading.id.trim() !== '').map(headingEntry);
  if (entries.length === 0) return text;
  const line = entries.join('; ');
  return text.startsWith(`${line}\n`) ? text : `${line}\n\n${text}`;
}

function replyWithNext(deps: NotifierDeps, notice: Notice): Notice {
  if (deps.decisionQueue !== true || notice.kind !== 'conversation_reply' || notice.topic !== undefined || notice.buttons !== undefined) return notice;
  const buttons = pausedWalkButtons(deps.db, deps.now());
  return buttons.length === 0 ? notice : { ...notice, buttons };
}

async function notifyNow(deps: NotifierDeps, sent: Notice): Promise<NotifyResult> {
  const original = replyWithNext(deps, asksKevin(sent.message) && isLogKind(sent.kind) ? { ...sent, kind: 'question' } : sent);
  const redacted = deps.redactor.redact(withTicketHeading(original.text, original.tickets));
  const text = original.verbatim === true ? redacted : plainMessage(redacted);
  const overnight = bandAt(deps.now(), deps.tz) === 'overnight';
  const derived = original.about === undefined ? original.ref : noticeRef(original.kind, original.about);
  const notice: Notice = isCapped(original.kind) ? { ...original, ref: derived ?? redacted } : { ...original, ...(derived === undefined ? {} : { ref: derived }) };
  const emergency = isEmergency(notice.ref);
  const logged = deps.decisionQueue === true && isLogKind(notice.kind) && !emergency;
  const silent = overnight && !emergency;
  if (deps.decisionQueue === true && deps.newsletter === true && (notice.kind === 'brief' || notice.kind === 'digest') && notice.ref !== undefined) {
    const result = await postDailyUpdate(queueHost(deps), { ref: notice.ref, lead: text, news: original.news });
    logNotice(deps, notice, result, silent);
    return result;
  }
  const labelled = original.buttons?.map((button) => ({ label: deps.redactor.redact(button.label), data: button.data }));
  const buttons = original.verbatim === true ? labelled : plainLabels(labelled);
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
  const queueable = original.storedText === undefined && original.topicOnly !== true;
  if (queueable && !emergency && pendingCount(deps) > 0) {
    const { waiting, isBlocked } = await resendPendingNow(deps);
    if (waiting >= MAX_PENDING_NOTICES) throw new Error(`notice not sent: ${waiting} notices already wait for Telegram`);
    if (isBlocked) return queueNotice(deps, notice, text, pending, silent);
  }
  let messageIds: readonly number[] | void;
  try {
    messageIds = await sendOrFallBack(deps, text, pending, silent, { topicOnly: original.topicOnly === true });
  } catch (cause) {
    if (!queueable || !isSendFailure(cause) || !cause.retryable || pendingCount(deps) >= MAX_PENDING_NOTICES) throw cause;
    return queueNotice(deps, notice, text, { ...pending, deliveredChunks: cause.deliveredChunks }, silent);
  }
  const messageId = original.storedText === undefined ? singleMessageId(messageIds) : null;
  record(deps, notice, original.storedText ?? text, { sent: true, held: false, messageId, topic: pending.topic });
  if (queueItem !== undefined && isDecisionKind(queueItem.kind) && pending.topic === undefined && messageId !== null) markShown(queueHost(deps), queueItem, messageId);
  logNotice(deps, notice, 'sent', silent);
  return 'sent';
}

async function updateInPlace(deps: NotifierDeps, oldRef: string, notice: Notice, text: string, buttons: NoticeButton[]): Promise<boolean> {
  const since = new Date(deps.now().getTime() - EDIT_WINDOW_MS).toISOString();
  const row = deps.db
    .prepare('SELECT id, kind, message_id, topic FROM notices WHERE ref = ? AND sent = 1 AND message_id IS NOT NULL AND settled IS NULL AND ts >= ? ORDER BY id DESC LIMIT 1')
    .get(oldRef, since);
  if (row === undefined || deps.edit === undefined || notice.storedText !== undefined) return false;
  const topic = row['topic'] === null ? undefined : String(row['topic']);
  try {
    if (text.length > MAX_EDIT_LENGTH) throw new Error('edited text too long');
    await deps.edit(Number(row['message_id']), text, { layout: PHONE_LAYOUT_KINDS.includes(notice.kind), buttons: [...buttons, ...(topic === undefined ? walkButtonsOn(deps.db, Number(row['message_id'])) : [])], ...(topic === undefined ? {} : { topic }) });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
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
  const onFiled = notice.fromModel === true ? {} : { onFiled: (input: CreateTicketInput, filed: WorkbenchTicket) => { recordCheckFiling(deps.db, deps.redactor, input, filed); } };
  const problem = { ref: notice.ref, topic: topic === GENERAL_TOPIC ? undefined : topic, text: item.text, at: deps.now().toISOString(), ...onFiled };
  try {
    const ticket = await ownerTicketFor(deps.logOwner, deps.db, problem, (message) => {
      appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'warn', payload: { stage: 'log_owner_ticket', ref: problem.ref, message } });
    });
    return { ...item, tickets: [ticket.trim().toUpperCase()] };
  } catch (cause) {
    appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'error', payload: { stage: 'log_owner_ticket', ref: notice.ref, message: cause instanceof Error ? cause.message : String(cause) } });
    return item;
  }
}

function queueItemOf(deps: NotifierDeps, notice: Notice, original: Notice, text: string, pending: PendingSend): QueueItemInput | undefined {
  if (deps.decisionQueue !== true) return undefined;
  const kind = notice.kind;
  if (!isLogKind(kind) && !isDecisionKind(kind)) return undefined;
  if (original.storedText !== undefined) return undefined;
  if (isDecisionKind(kind) && original.bypassQueue !== undefined) return undefined;
  const tickets = [...new Set([...(original.decision?.tickets ?? []), ...(original.about?.tickets ?? []), ...(original.tickets ?? []).map((heading) => heading.id)].map((id) => id.trim().toUpperCase()).filter((id) => id !== ''))];
  const send: QueueItemInput['send'] = { layout: pending.layout };
  if (pending.buttons !== undefined) send.buttons = pending.buttons;
  if (pending.noLinkPreview === true) send.noLinkPreview = true;
  return { kind, ref: notice.ref, text, send, tickets, decisionKey: original.decision?.key, standalone: asksKevin(original.message) };
}

function queueHost(deps: NotifierDeps): QueueHost {
  const host: QueueHost = {
    db: deps.db,
    redactor: deps.redactor,
    now: deps.now,
    tz: deps.tz,
    newsletter: deps.newsletter === true,
    overnight: () => bandAt(deps.now(), deps.tz) === 'overnight',
    send: (text, opts) => {
      const options: SendOptions = { silent: opts.silent, layout: opts.layout };
      if (opts.buttons !== undefined && opts.buttons.length > 0) options.buttons = opts.buttons;
      if (opts.noLinkPreview === true) options.noLinkPreview = true;
      return deps.send(text, options);
    },
    retries: retryStore(deps, false),
    keptRetries: retryStore(deps, true),
    recordSent: (kind, ref, text, messageId) => record(deps, { kind, text, ...(ref === undefined ? {} : { ref }) }, text, { sent: true, held: false, messageId }),
  };
  const edit = deps.edit;
  if (edit !== undefined) host.edit = (messageId, text, buttons) => edit(messageId, text, { layout: false, buttons });
  if (deps.remove !== undefined) host.remove = deps.remove;
  if (deps.setButtons !== undefined) host.setButtons = deps.setButtons;
  return host;
}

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

export function unsentNoticeTimes(db: DatabaseSync): string[] {
  return db.prepare('SELECT ts FROM notices WHERE pending_send IS NOT NULL').all().map((row) => String(row['ts']));
}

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

function retryKey(id: number): string {
  return `notice:${id}`;
}

function lostTextOf(notice: Notice): string {
  return notice.text.trim() === '' ? `a ${notice.kind} notice with no text` : notice.text;
}

function stuckToTryThisPass(deps: NotifierDeps, ids: readonly number[]): Set<number> {
  const stuck = ids
    .map((id) => ({ id, tries: triesSoFar(deps.db, retryKey(id)) }))
    .filter(({ tries }) => tries >= TRIES_BEFORE_STEPPING_ASIDE)
    .sort((a, b) => a.tries - b.tries || a.id - b.id);
  return new Set(stuck.slice(0, MAX_STUCK_TRIED_PER_PASS).map(({ id }) => id));
}

function dropPending(deps: NotifierDeps, id: number, notice: Notice, message: string): void {
  deps.db.prepare('DELETE FROM notices WHERE id = ?').run(id);
  forgetRetry(deps.db, retryKey(id));
  appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'error', payload: { stage: 'notice_resend', kind: notice.kind, ref: notice.ref ?? null, message } });
}

function mustArrive(notice: Notice): boolean {
  return notice.ref === GAVE_UP_REF || isEmergency(notice.ref) || MUST_ARRIVE_KINDS.includes(notice.kind);
}

function recordStillTrying(deps: NotifierDeps, lost: string, tries: number): void {
  appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'error', payload: { stage: 'notice_still_trying', tries, message: lost } });
}

function retryStore(deps: NotifierDeps, isKept: boolean): RetryStore {
  return {
    db: deps.db,
    now: deps.now,
    tellLost: async (lost, tries) => (isKept ? recordStillTrying(deps, lost, tries) : tellGaveUp(deps, lost)),
    reportError: (message) => {
      appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'error', payload: { stage: 'notice_gave_up', message } });
    },
  };
}

function textNow(deps: NotifierDeps, id: number, textAtPassStart: string): string {
  const row = deps.db.prepare('SELECT text FROM notices WHERE id = ?').get(id);
  return row === undefined ? textAtPassStart : String(row['text']);
}

function queueGaveUpMessage(deps: NotifierDeps, lost: string): void {
  const waiting = deps.db.prepare('SELECT id, text FROM notices WHERE ref = ? AND pending_send IS NOT NULL ORDER BY id LIMIT 1').get(GAVE_UP_REF);
  if (waiting !== undefined) {
    deps.db.prepare('UPDATE notices SET text = ? WHERE id = ?').run(`${String(waiting['text'])}\n- ${lost}`, Number(waiting['id']));
    return;
  }
  const notice: Notice = { kind: 'exception', ref: GAVE_UP_REF, text: `${GAVE_UP_HEADLINE}:\n- ${lost}` };
  queueNotice(deps, notice, notice.text, { layout: false, deliveredChunks: 0 }, false);
}

async function tellGaveUp(deps: NotifierDeps, lost: string): Promise<void> {
  queueGaveUpMessage(deps, lost);
  const text = `${GAVE_UP_HEADLINE}: ${lost}`;
  const notice: Notice = { kind: 'exception', ref: GAVE_UP_REF, text, fromModel: true };
  if (deps.decisionQueue !== true) return;
  const item: QueueItemInput = { kind: 'exception', ref: GAVE_UP_REF, text: `${GAVE_UP_HEADLINE}.`, send: { layout: true }, tickets: [], decisionKey: undefined, standalone: false };
  const owned = await withLogOwner(deps, notice, undefined, item);
  logNotice(deps, notice, await logEntry(queueHost(deps), { ...owned, text }), true);
}

function keepTrying(deps: NotifierDeps, id: number, notice: Notice, progress: PendingSend, unsaid: string | undefined): void {
  deps.db.prepare('UPDATE notices SET pending_send = ? WHERE id = ?').run(JSON.stringify(progress), id);
  if (unsaid === undefined) return;
  appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'error', payload: { stage: 'notice_gave_up', kind: notice.kind, ref: notice.ref ?? null, message: unsaid } });
}

interface ResendPass {
  waiting: number;
  isBlocked: boolean;
}

async function resendPendingNow(deps: NotifierDeps): Promise<ResendPass> {
  const rows = deps.db.prepare('SELECT id, kind, ref, text, pending_send FROM notices WHERE pending_send IS NOT NULL ORDER BY id').all();
  const stuckTurn = stuckToTryThisPass(deps, rows.map((row) => Number(row['id'])));
  for (const row of rows) {
    const id = Number(row['id']);
    if (triesSoFar(deps.db, retryKey(id)) >= TRIES_BEFORE_STEPPING_ASIDE && !stuckTurn.has(id)) continue;
    const notice = toNotice(row);
    const pending = parsePending(row['pending_send']);
    if (pending === undefined) {
      dropPending(deps, id, notice, 'unreadable pending send state');
      continue;
    }
    const emergency = isEmergency(notice.ref);
    if (isCapped(notice.kind) && !emergency && alertsSentToday(deps) >= MAX_ALERTS_PER_LOCAL_DAY) {
      deps.db.prepare('UPDATE notices SET pending_send = NULL, held = 1 WHERE id = ?').run(id);
      forgetRetry(deps.db, retryKey(id));
      logNotice(deps, notice, 'held', bandAt(deps.now(), deps.tz) === 'overnight');
      continue;
    }
    const silent = bandAt(deps.now(), deps.tz) === 'overnight' && !emergency;
    const topic = await resolvedTopic(deps, pending.topic);
    if (topic === undefined) delete pending.topic;
    else pending.topic = topic;
    const isKept = mustArrive(notice);
    const sent = await tryWithLimit(retryStore(deps, isKept), {
      key: retryKey(id),
      lost: lostTextOf(notice),
      limit: { tries: MAX_NOTICE_TRIES, within: NOTICE_GIVE_UP_AFTER_MS, atLeast: MIN_TRIES_BEFORE_TIME_LIMIT },
      isRetryable: (cause) => isSendFailure(cause) && cause.retryable,
      run: () => sendOrFallBack(deps, textNow(deps, id, notice.text), pending, silent, { noRetry: true }),
    });
    if (sent.kind === 'again') {
      const deliveredChunks = Math.max(pending.deliveredChunks, isSendFailure(sent.cause) ? sent.cause.deliveredChunks : 0);
      keepTrying(deps, id, notice, { ...pending, deliveredChunks }, sent.unsaid);
    }
    if (sent.kind === 'again' && sent.tries < TRIES_BEFORE_STEPPING_ASIDE) return { waiting: pendingCount(deps), isBlocked: true };
    if (sent.kind === 'again' || (sent.kind === 'gave_up' && isKept)) continue;
    if (sent.kind !== 'ok') {
      const why = sent.cause instanceof Error ? sent.cause.message : String(sent.cause);
      dropPending(deps, id, notice, sent.kind === 'gave_up' ? `gave up after ${sent.tries} tries: ${why}` : why);
      continue;
    }
    const messageIds = sent.value;
    const messageId = pending.deliveredChunks === 0 ? singleMessageId(messageIds) : null;
    deps.db.prepare('UPDATE notices SET sent = 1, pending_send = NULL, ts = ?, message_id = ?, topic = ? WHERE id = ?').run(deps.now().toISOString(), messageId, pending.topic ?? null, id);
    logNotice(deps, notice, 'sent', silent);
  }
  return { waiting: pendingCount(deps), isBlocked: false };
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
  const text = plainMessage(deps.redactor.redact(update(String(row['text']))));
  try {
    if (deps.edit === undefined) throw new Error('editing is not available');
    if (text.length > MAX_EDIT_LENGTH) throw new Error('edited text too long');
    const messageId = Number(row['message_id']);
    const inTopic = row['topic'] !== null && row['topic'] !== undefined;
    const place = inTopic ? { topic: String(row['topic']) } : { buttons: walkButtonsOn(deps.db, messageId) };
    await deps.edit(messageId, text, { layout: PHONE_LAYOUT_KINDS.includes(String(row['kind']) as NoticeKind), ...place });
  } catch (cause) {
    settle(deps, id, 'edit_failed');
    appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'error', payload: { stage: 'notice_edit', ref, message: cause instanceof Error ? cause.message : String(cause) } });
    return 'failed';
  }
  settle(deps, id, 'edited');
  appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'notice_edit', payload: { ref } });
  return 'edited';
}

async function editByRefNow(deps: NotifierDeps, ref: string, update: (sentText: string) => string): Promise<EditResult[]> {
  if (deps.decisionQueue === true && withdrawQuestion(deps.db, ref)) await refreshSummary(queueHost(deps));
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
  const sendState = JSON.stringify({ layout: true, buttons });
  if (buttons.length > 0) buttons.push(...walkButtonsOn(deps.db, messageId));
  try {
    if (deps.edit === undefined) throw new Error('editing is not available');
    await deps.edit(messageId, text, { layout: true, buttons });
    deps.db.prepare("UPDATE decision_queue SET send_state = ? WHERE message_id = ? AND state = 'shown'").run(sendState, messageId);
    return messageId;
  } catch (cause) {
    appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'warn', payload: { stage: 'notice_replace_edit', message: cause instanceof Error ? cause.message : String(cause) } });
  }
  const options: SendOptions = { silent: bandAt(deps.now(), deps.tz) === 'overnight', layout: true };
  if (buttons.length > 0) options.buttons = buttons;
  const sent = singleMessageId(await deps.send(text, options));
  try {
    await deps.remove?.(messageId);
  } catch (cause) {
    appendEvent(deps.db, deps.redactor, { actor: NOTIFIER_ACTOR, kind: 'warn', payload: { stage: 'notice_replace_remove', message: cause instanceof Error ? cause.message : String(cause) } });
  }
  if (sent === null) return undefined;
  deps.db.prepare('UPDATE notices SET message_id = ? WHERE message_id = ? AND topic IS NULL').run(sent, messageId);
  deps.db.prepare("UPDATE decision_queue SET message_id = ?, send_state = ? WHERE message_id = ? AND state = 'shown'").run(sent, sendState, messageId);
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

export function createNotifier(deps: NotifierDeps): Notifier {
  const queue = new SerialQueue();
  const updateLater = (update: (host: QueueHost) => Promise<void>): void => {
    queue.run(() => update(queueHost(deps))).catch((cause: unknown) => {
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
        const { waiting, isBlocked } = await resendPendingNow(deps);
        if (deps.decisionQueue === true && !isBlocked) await refreshSummary(queueHost(deps));
        if (deps.decisionQueue === true && deps.newsletter === true && !isBlocked) await postSummaryIfDue(queueHost(deps));
        return waiting;
      });
    },
    markAnswered(messageId) {
      markAnsweredNow(deps, messageId);
      if (deps.decisionQueue === true && settleOpen(deps.db, { messageId })) updateLater((host) => walkOnFrom(host, messageId));
    },
    editByRef(ref, update) {
      return queue.run(() => editByRefNow(deps, ref, update));
    },
    async queueTap(data, messageId) {
      if (deps.decisionQueue !== true) return false;
      return queue.run(() => handleQueueTap(queueHost(deps), data, messageId));
    },
    kevinWrote() {
      if (deps.decisionQueue === true && settleOpen(deps.db, { typed: true })) updateLater(refreshSummary);
    },
    replace(messageId, text, buttons) {
      return queue.run(() => replaceNow(deps, messageId, text, buttons));
    },
  };
}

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

export const NO_REPLY = 'NO_REPLY';

const WORDLESS_TURN_REPLY = 'I finished that without writing a reply. Ask again if you expected one.';

function isNoReply(reply: string): boolean {
  const trimmed = reply.trim();
  return trimmed === '' || trimmed.replace(/[^A-Za-z_]/g, '') === NO_REPLY;
}

export async function deliverTurnReply(notifier: Pick<Notifier, 'notify'>, origin: TurnOrigin, reply: string, spokeInTurn: boolean): Promise<void> {
  if (origin.kind !== 'kevin_telegram') return;
  if (!isNoReply(reply)) {
    await notifier.notify({ kind: 'conversation_reply', text: reply });
    return;
  }
  if (origin.tapped === true || spokeInTurn) return;
  await notifier.notify({ kind: 'conversation_reply', text: WORDLESS_TURN_REPLY });
}
