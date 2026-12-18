import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import type { NoticeButton } from './notifier.js';

/**
 * BULLPEN-174: Kevin's decision queue. Questions (and exception notices that need no decision) that arrive while
 * another one is open, or overnight, wait here instead of each pinging Kevin. His chat then holds one summary message
 * ("5 in decision queue", Ready button) that is edited in place as the queue grows or shrinks; when an edit fails
 * (too old, deleted) the summary is deleted and sent again, so there is never more than one. Tapping Ready shows the
 * next item with its own buttons; answering it updates the count. Questions about the same ticket or the same decision
 * collapse into one item, keeping the newest.
 */

export const QUEUE_READY_DATA = 'dq:ready';
export const QUEUE_NOTICES_DATA = 'dq:notices';
const QUEUE_ACTOR = 'bullpen';
/** Telegram does not edit a message older than 48 h (BULLPEN-100). */
const SUMMARY_EDIT_WINDOW_MS = 48 * 60 * 60 * 1000;
const VIEW_TEXT_LIMIT = 200;

export type QueueKind = 'question' | 'exception';

/** How a queued item is sent when Kevin asks for it (always to his private chat). */
export interface QueuedSend {
  layout: boolean;
  buttons?: NoticeButton[];
  noLinkPreview?: boolean;
}

export interface QueueItemInput {
  kind: QueueKind;
  ref: string | undefined;
  /** As it is sent: redacted and in plain words already. */
  text: string;
  send: QueuedSend;
  /** Ticket ids the item is about (upper case). */
  tickets: readonly string[];
  /** The decision's own short name, when the asker gave one. */
  decisionKey: string | undefined;
}

export interface QueueHost {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  /** True 23:00-07:00 (BULLPEN_TZ): sends are silent. */
  overnight: () => boolean;
  /** Sends to Kevin's private chat; the message ids of the bubbles delivered. */
  send: (text: string, opts: { silent: boolean; layout: boolean; buttons?: NoticeButton[]; noLinkPreview?: boolean }) => Promise<readonly number[] | void>;
  /** editMessageText with these buttons (none when empty). Absent: the summary is always replaced. */
  edit?: (messageId: number, text: string, buttons: NoticeButton[]) => Promise<void>;
  /** deleteMessage. Absent or failing: the old summary is left (logged) and a new one is sent. */
  remove?: (messageId: number) => Promise<void>;
  /** Records a message sent to Kevin in `notices` (so taps, stale-ask edits and the status preface see it). */
  recordSent: (kind: 'question' | 'command_reply', ref: string | undefined, text: string, messageId: number | null) => void;
}

interface ItemRow {
  id: number;
  kind: QueueKind;
  ref: string | null;
  text: string;
  send: QueuedSend;
  tickets: string[];
  decisionKey: string;
  state: string;
}

interface SummaryRow {
  messageId: number | null;
  ts: string;
  text: string;
  buttons: string;
  answered: number;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'now', 'that', 'this', 'with', 'should', 'can', 'could', 'would', 'will', 'you', 'your', 'are',
  'is', 'it', 'its', 'of', 'to', 'on', 'in', 'or', 'ok', 'okay', 'go', 'ahead', 'want', 'do', 'does', 'did', 'be',
  'one', 'from', 'into', 'any', 'all', 'yes', 'not', 'what', 'which', 'when', 'how', 'out', 'off', 'still', 'shall',
  'kevin', 'please', 'also', 'there', 'then', 'than', 'about', 'have', 'has', 'was', 'were', 'been', 'being',
]);

/** Content words of a question, ticket codes left out, lightly stemmed so "retiring" and "retire" meet. */
function contentWords(text: string): Set<string> {
  const words = text.toLowerCase().replace(/\b[a-z][a-z0-9]*-\d+\b/g, ' ').split(/[^\p{L}\p{N}]+/u);
  const out = new Set<string>();
  for (const word of words) {
    if (word.length < 3 || STOP_WORDS.has(word)) continue;
    out.add(word.replace(/(ing|ed|es|s|e)$/, ''));
  }
  return out;
}

/** Min-set word overlap and shared-word floor for two unlabelled questions to count as one decision. */
const SAME_WORDS_OVERLAP = 0.8;
const SAME_WORDS_MIN_SHARED = 4;

/**
 * Two questions are one decision when they name the same ticket, carry the same decision name, or (when at least one
 * names no ticket) share nearly all their content words.
 */
export function sameDecision(a: Pick<QueueItemInput, 'text' | 'tickets' | 'decisionKey'>, b: Pick<QueueItemInput, 'text' | 'tickets' | 'decisionKey'>): boolean {
  if (a.tickets.some((id) => b.tickets.includes(id))) return true;
  const keyA = decisionKeyOf(a.decisionKey);
  if (keyA !== '' && keyA === decisionKeyOf(b.decisionKey)) return true;
  if (a.tickets.length > 0 && b.tickets.length > 0) return false;
  const left = contentWords(a.text);
  const right = contentWords(b.text);
  const shared = [...left].filter((word) => right.has(word)).length;
  const smaller = Math.min(left.size, right.size);
  return smaller > 0 && shared >= SAME_WORDS_MIN_SHARED && shared / smaller >= SAME_WORDS_OVERLAP;
}

function decisionKeyOf(key: string | undefined): string {
  return (key ?? '').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');
}

function parseSend(raw: unknown): QueuedSend {
  try {
    const value = JSON.parse(String(raw)) as Record<string, unknown>;
    const send: QueuedSend = { layout: value['layout'] === true };
    if (Array.isArray(value['buttons'])) send.buttons = value['buttons'] as NoticeButton[];
    if (value['noLinkPreview'] === true) send.noLinkPreview = true;
    return send;
  } catch {
    return { layout: false };
  }
}

function toItem(row: Record<string, unknown>): ItemRow {
  const tickets = String(row['tickets'] ?? '');
  return {
    id: Number(row['id']),
    kind: String(row['kind']) as QueueKind,
    ref: row['ref'] === null ? null : String(row['ref']),
    text: String(row['text']),
    send: parseSend(row['send_state']),
    tickets: tickets === '' ? [] : tickets.split(','),
    decisionKey: String(row['decision_key'] ?? ''),
    state: String(row['state']),
  };
}

function items(db: DatabaseSync, where: string, ...params: (string | number)[]): ItemRow[] {
  return db.prepare(`SELECT id, kind, ref, text, send_state, tickets, decision_key, state FROM decision_queue WHERE ${where} ORDER BY id`).all(...params).map(toItem);
}

function setState(db: DatabaseSync, id: number, state: string, messageId?: number | null): void {
  if (messageId === undefined) db.prepare('UPDATE decision_queue SET state = ? WHERE id = ?').run(state, id);
  else db.prepare('UPDATE decision_queue SET state = ?, message_id = ? WHERE id = ?').run(state, messageId, id);
}

function summaryRow(db: DatabaseSync): SummaryRow | undefined {
  const row = db.prepare('SELECT message_id, ts, text, buttons, answered FROM decision_summary WHERE id = 1').get();
  if (row === undefined) return undefined;
  return { messageId: row['message_id'] === null ? null : Number(row['message_id']), ts: String(row['ts']), text: String(row['text']), buttons: String(row['buttons']), answered: Number(row['answered']) };
}

function log(host: QueueHost, payload: Record<string, unknown>, kind: 'decision_queue' | 'error' = 'decision_queue'): void {
  appendEvent(host.db, host.redactor, { actor: QUEUE_ACTOR, kind, payload });
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Whether a new item must wait in the queue rather than go out now: overnight always; otherwise while a summary is up
 * or items wait, and (for a question) while Kevin has a question from the queue open.
 */
export function mustQueue(host: Pick<QueueHost, 'db' | 'overnight'>, kind: QueueKind): boolean {
  if (host.overnight()) return true;
  if (summaryRow(host.db) !== undefined) return true;
  const busy = host.db.prepare(`SELECT 1 FROM decision_queue WHERE state = 'waiting' ${kind === 'question' ? "OR state = 'shown'" : ''} LIMIT 1`).get();
  return busy !== undefined;
}

function insert(db: DatabaseSync, now: Date, item: QueueItemInput, state: 'waiting' | 'shown', messageId: number | null): number {
  const result = db
    .prepare('INSERT INTO decision_queue (ts, kind, ref, text, send_state, tickets, decision_key, state, message_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(now.toISOString(), item.kind, item.ref ?? null, item.text, JSON.stringify(item.send), [...item.tickets].sort().join(','), decisionKeyOf(item.decisionKey), state, messageId);
  return Number(result.lastInsertRowid);
}

/** A question sent straight to Kevin's private chat: tracked as open, so the next one waits behind it. */
export function markShown(host: Pick<QueueHost, 'db' | 'now'>, item: QueueItemInput, messageId: number | null): void {
  insert(host.db, host.now(), item, 'shown', messageId);
}

/**
 * Puts an item in the queue and brings the summary up to date. A question that is the same decision as one Kevin has
 * open returns `deduped` (nothing is added); one that matches waiting questions replaces them (newest kept).
 */
export async function enqueue(host: QueueHost, item: QueueItemInput): Promise<'waiting' | 'deduped'> {
  if (item.kind === 'question') {
    const open = items(host.db, "kind = 'question' AND state IN ('waiting', 'shown')").filter((other) => sameDecision(other, item));
    const shown = open.find((other) => other.state === 'shown');
    if (shown !== undefined) {
      log(host, { action: 'deduped', ref: item.ref ?? null, open: shown.id });
      return 'deduped';
    }
    for (const older of open) setState(host.db, older.id, 'replaced');
    if (open.length > 0) log(host, { action: 'replaced', items: open.map((older) => older.id) });
  }
  const id = insert(host.db, host.now(), item, 'waiting', null);
  log(host, { action: 'queued', item: id, kind: item.kind, ref: item.ref ?? null });
  await refreshSummary(host);
  return 'waiting';
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** The summary's text and buttons for the queue as it stands; undefined when nothing waits. */
function wantedSummary(db: DatabaseSync, answered: number): { text: string; buttons: NoticeButton[] } | undefined {
  const waiting = items(db, "state = 'waiting'");
  const questions = waiting.filter((item) => item.kind === 'question').length;
  const notices = waiting.length - questions;
  if (waiting.length === 0) return undefined;
  const open = db.prepare("SELECT 1 FROM decision_queue WHERE state = 'shown' AND kind = 'question' LIMIT 1").get() !== undefined;
  let line: string;
  if (questions === 0) line = `${plural(notices, 'notice')} waiting, no decisions.`;
  else if (open) line = `${questions} more in decision queue after the open one.`;
  else if (answered > 0) line = `${questions} left in decision queue. Ready for next?`;
  else line = `${questions} in decision queue.`;
  const buttons: NoticeButton[] = [];
  if (questions > 0) buttons.push({ label: 'Ready', data: QUEUE_READY_DATA });
  if (notices > 0) {
    if (questions > 0) line += ` Plus ${plural(notices, 'notice')}.`;
    buttons.push({ label: `Notices (${notices})`, data: QUEUE_NOTICES_DATA });
  }
  return { text: line, buttons };
}

async function tryEdit(host: QueueHost, row: SummaryRow, text: string, buttons: NoticeButton[]): Promise<boolean> {
  if (row.messageId === null || host.edit === undefined) return false;
  if (host.now().getTime() - Date.parse(row.ts) >= SUMMARY_EDIT_WINDOW_MS) return false;
  try {
    await host.edit(row.messageId, text, buttons);
    return true;
  } catch (cause) {
    // Telegram refuses an edit that changes nothing: the message already says this.
    if (/not modified/i.test(errorText(cause))) return true;
    log(host, { stage: 'decision_summary_edit', message: errorText(cause) }, 'error');
    return false;
  }
}

/** Deletes a summary message; a failure is logged (the message stays, Bullpen forgets it). */
async function removeSummary(host: QueueHost, messageId: number): Promise<void> {
  try {
    if (host.remove === undefined) throw new Error('deleting is not available');
    await host.remove(messageId);
    log(host, { action: 'summary_deleted' });
  } catch (cause) {
    log(host, { stage: 'decision_summary_delete', message: errorText(cause) }, 'error');
  }
}

/**
 * Makes Kevin's chat hold exactly one summary that matches the queue: edited in place; when that fails, the old one
 * is deleted and a new one sent. With nothing waiting, the summary says so and is forgotten. Never throws for an
 * edit or delete; a failed send leaves the summary marked unsent, and the next refresh sends it.
 */
export async function refreshSummary(host: QueueHost): Promise<void> {
  const row = summaryRow(host.db);
  const wanted = wantedSummary(host.db, row?.answered ?? 0);
  if (wanted === undefined) {
    if (row === undefined) return;
    host.db.prepare('DELETE FROM decision_summary WHERE id = 1').run();
    if (row.messageId === null) return;
    // A summary that cannot say it is clear goes, so no dead Ready button is left.
    if (await tryEdit(host, row, 'Decision queue clear.', [])) log(host, { action: 'summary_cleared' });
    else await removeSummary(host, row.messageId);
    return;
  }
  const buttons = JSON.stringify(wanted.buttons);
  if (row !== undefined && row.messageId !== null && row.text === wanted.text && row.buttons === buttons) return;
  if (row !== undefined && await tryEdit(host, row, wanted.text, wanted.buttons)) {
    host.db.prepare('UPDATE decision_summary SET text = ?, buttons = ? WHERE id = 1').run(wanted.text, buttons);
    log(host, { action: 'summary_edited' });
    return;
  }
  if (row?.messageId !== null && row?.messageId !== undefined) await removeSummary(host, row.messageId);
  // Marked unsent first: if the send fails, the next refresh sends it rather than editing a deleted message.
  host.db
    .prepare('INSERT INTO decision_summary (id, message_id, ts, text, buttons, answered) VALUES (1, NULL, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET message_id = NULL, ts = excluded.ts, text = excluded.text, buttons = excluded.buttons')
    .run(host.now().toISOString(), wanted.text, buttons, row?.answered ?? 0);
  const ids = await host.send(wanted.text, { silent: host.overnight(), layout: false, buttons: wanted.buttons });
  const messageId = ids !== undefined && ids.length === 1 ? ids[0] ?? null : null;
  host.db.prepare('UPDATE decision_summary SET message_id = ? WHERE id = 1').run(messageId);
  log(host, { action: 'summary_sent' });
}

/** Kevin tapped Ready: an open question he skipped stays answerable by its buttons; the next one is sent. */
async function showNext(host: QueueHost): Promise<void> {
  for (const open of items(host.db, "state = 'shown'")) setState(host.db, open.id, 'skipped');
  const next = items(host.db, "state = 'waiting' AND kind = 'question'")[0];
  if (next !== undefined) {
    // Kevin asked for it: never silent.
    const ids = await host.send(next.text, { silent: false, ...next.send });
    const messageId = ids !== undefined && ids.length === 1 ? ids[0] ?? null : null;
    host.recordSent('question', next.ref ?? undefined, next.text, messageId);
    setState(host.db, next.id, 'shown', messageId);
    log(host, { action: 'shown', item: next.id });
  }
  await refreshSummary(host);
}

/** Kevin tapped Notices: every waiting notice in one message. */
async function showNotices(host: QueueHost): Promise<void> {
  const notices = items(host.db, "state = 'waiting' AND kind = 'exception'");
  if (notices.length > 0) {
    const text = notices.map((notice) => notice.text).join('\n\n');
    const ids = await host.send(text, { silent: false, layout: true });
    host.recordSent('command_reply', undefined, text, ids !== undefined && ids.length === 1 ? ids[0] ?? null : null);
    for (const notice of notices) setState(host.db, notice.id, 'done');
    log(host, { action: 'notices_shown', items: notices.map((notice) => notice.id) });
  }
  await refreshSummary(host);
}

/**
 * A tap on one of the queue's own buttons; false for any other button. Telegram already removed the tapped message's
 * buttons, so the summary is redrawn whatever the tap leads to.
 */
export async function handleQueueTap(host: QueueHost, data: string, messageId: number): Promise<boolean> {
  if (data !== QUEUE_READY_DATA && data !== QUEUE_NOTICES_DATA) return false;
  host.db.prepare("UPDATE decision_summary SET buttons = '[]' WHERE id = 1 AND message_id = ?").run(messageId);
  if (data === QUEUE_READY_DATA) await showNext(host);
  else await showNotices(host);
  return true;
}

/**
 * Kevin answered the open question carried by this message (a button tap) or, with `typed`, wrote anything (which
 * answers an open question that has no buttons). Returns true when the queue changed and the summary needs a refresh.
 */
export function settleOpen(db: DatabaseSync, answer: { messageId: number } | { typed: true }): boolean {
  const settled = 'messageId' in answer
    ? items(db, "state = 'shown' AND message_id = ?", answer.messageId)
    : items(db, "state = 'shown' AND kind = 'question'").filter((item) => (item.send.buttons ?? []).length === 0);
  for (const item of settled) setState(db, item.id, 'answered');
  if (settled.length > 0) db.prepare('UPDATE decision_summary SET answered = answered + ? WHERE id = 1').run(settled.length);
  return settled.length > 0;
}

/**
 * A question whose ticket moved on (stale-asks) is withdrawn: a waiting one leaves the queue unseen; BULLPEN-193: one
 * on Kevin's screen no longer holds the next question back. True when either did.
 */
export function withdrawQuestion(db: DatabaseSync, ref: string): boolean {
  const dropped = Number(db.prepare("UPDATE decision_queue SET state = 'dropped' WHERE ref = ? AND state = 'waiting'").run(ref).changes);
  const withdrawn = Number(db.prepare("UPDATE decision_queue SET state = 'withdrawn' WHERE ref = ? AND state = 'shown'").run(ref).changes);
  return dropped + withdrawn > 0;
}

/** Refs of ticket questions still waiting in the queue (stale-asks checks them too). */
export function waitingAskRefs(db: DatabaseSync): string[] {
  return db.prepare("SELECT DISTINCT ref FROM decision_queue WHERE state = 'waiting' AND ref LIKE 'ask:%'").all().map((row) => String(row['ref']));
}

export interface QueueView {
  /** Questions Kevin has not seen yet, oldest first. */
  waiting: { text: string; tickets: string[] }[];
  /** Notices folded into the summary, not seen yet. */
  notices: number;
  /** Questions on Kevin's screen that he has not answered. */
  open: { text: string; tickets: string[] }[];
}

/** What Leon may know of the queue: so he neither asks again nor talks about items Kevin has not seen. */
export function queueView(db: DatabaseSync): QueueView {
  const shorten = (item: ItemRow): { text: string; tickets: string[] } => ({ text: item.text.length <= VIEW_TEXT_LIMIT ? item.text : `${item.text.slice(0, VIEW_TEXT_LIMIT)}…`, tickets: item.tickets });
  const waiting = items(db, "state = 'waiting'");
  return {
    waiting: waiting.filter((item) => item.kind === 'question').map(shorten),
    notices: waiting.filter((item) => item.kind === 'exception').length,
    open: items(db, "state = 'shown' AND kind = 'question'").map(shorten),
  };
}
