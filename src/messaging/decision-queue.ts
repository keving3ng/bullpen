import type { DatabaseSync } from 'node:sqlite';
import { latestFireAtOrBefore, localParts, parseSchedule } from '../scheduler/schedule.js';
import { appendEvent } from '../store/events.js';
import { listJobs } from '../store/jobs.js';
import type { Redactor } from '../store/redact.js';
import { forgetRetry, tryWithLimit } from '../retry-limit.js';
import type { RetryLimit, RetryStore } from '../retry-limit.js';
import type { NoticeButton } from './notifier.js';
import { isSendFailure } from './send-failure.js';
import { recordWithdrawnButton } from './withdrawn-buttons.js';

export const QUEUE_READY_DATA = 'dq:ready';
export const QUEUE_LOG_DATA = 'dq:notices';
const QUEUE_NEXT_DATA = 'dq:next';
const NEXT_TAP_PATTERN = /^dq:next(?::(\d+))?$/;
const NEXT_LABEL = 'Next →';
const DONE_LABEL = 'Done';
const WALK_PAUSE_MS = 12 * 60 * 60 * 1000;
const QUEUE_ACTOR = 'bullpen';
const SUMMARY_EDIT_WINDOW_MS = 48 * 60 * 60 * 1000;
const VIEW_TEXT_LIMIT = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
const LOG_VIEW_DAYS = 7;
export const LOG_VIEW_MS = LOG_VIEW_DAYS * DAY_MS;
const LOG_SHOWN_MAX = 30;
const TWO_DIGITS = 2;
const HOUR_MS = 60 * 60 * 1000;
const MIN_TRIES = 30;
const DAILY_UPDATE_LIMIT: RetryLimit = { tries: 10_000, within: 23 * HOUR_MS, atLeast: MIN_TRIES };
const SUMMARY_LIMIT: RetryLimit = { tries: 10_000, within: DAY_MS, atLeast: MIN_TRIES };
const SUMMARY_RETRY_KEY = 'decision_summary';

export const DECISION_KINDS = ['question', 'approval_request'] as const;
export const LOG_KINDS = ['exception', 'job_report', 'rule_fired', 'prototype_news'] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];
export type LogKind = (typeof LOG_KINDS)[number];
export type QueueKind = DecisionKind | LogKind;
const DECISION_SQL = `kind IN (${DECISION_KINDS.map((kind) => `'${kind}'`).join(', ')})`;
const LOG_SQL = `kind NOT IN (${DECISION_KINDS.map((kind) => `'${kind}'`).join(', ')})`;

export function isDecisionKind(kind: string): kind is DecisionKind {
  return (DECISION_KINDS as readonly string[]).includes(kind);
}

export function isLogKind(kind: string): kind is LogKind {
  return (LOG_KINDS as readonly string[]).includes(kind);
}

export interface QueuedSend {
  layout: boolean;
  buttons?: NoticeButton[];
  noLinkPreview?: boolean;
}

export interface QueueItemInput {
  kind: QueueKind;
  ref: string | undefined;
  text: string;
  send: QueuedSend;
  tickets: readonly string[];
  decisionKey: string | undefined;
  standalone: boolean;
}

export interface QueueHost {
  newsletter: boolean;
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  tz: string;
  overnight: () => boolean;
  send: (text: string, opts: { silent: boolean; layout: boolean; buttons?: NoticeButton[]; noLinkPreview?: boolean }) => Promise<readonly number[] | void>;
  edit?: (messageId: number, text: string, buttons: NoticeButton[]) => Promise<void>;
  remove?: (messageId: number) => Promise<void>;
  setButtons?: (messageId: number, buttons: NoticeButton[]) => Promise<void>;
  retries: RetryStore;
  keptRetries: RetryStore;
  recordSent: (kind: DecisionKind | 'command_reply' | 'brief', ref: string | undefined, text: string, messageId: number | null) => void;
}

interface ItemRow {
  id: number;
  ts: string;
  kind: QueueKind;
  ref: string | null;
  text: string;
  send: QueuedSend;
  tickets: string[];
  decisionKey: string;
  state: string;
  standalone: boolean;
  messageId: number | null;
}

interface SummaryRow {
  messageId: number | null;
  ts: string;
  text: string;
  buttons: string;
  answered: number;
  lead: string | null;
  leadRef: string | null;
  unsent: boolean;
  newsThrough: string | null;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'now', 'that', 'this', 'with', 'should', 'can', 'could', 'would', 'will', 'you', 'your', 'are',
  'is', 'it', 'its', 'of', 'to', 'on', 'in', 'or', 'ok', 'okay', 'go', 'ahead', 'want', 'do', 'does', 'did', 'be',
  'one', 'from', 'into', 'any', 'all', 'yes', 'not', 'what', 'which', 'when', 'how', 'out', 'off', 'still', 'shall',
  'kevin', 'please', 'also', 'there', 'then', 'than', 'about', 'have', 'has', 'was', 'were', 'been', 'being',
]);

function contentWords(text: string): Set<string> {
  const words = text.toLowerCase().replace(/\b[a-z][a-z0-9]*-\d+\b/g, ' ').split(/[^\p{L}\p{N}]+/u);
  const out = new Set<string>();
  for (const word of words) {
    if (word.length < 3 || STOP_WORDS.has(word)) continue;
    out.add(word.replace(/(ing|ed|es|s|e)$/, ''));
  }
  return out;
}

const SAME_WORDS_OVERLAP = 0.8;
const SAME_WORDS_MIN_SHARED = 4;

type DecisionLike = Pick<QueueItemInput, 'text' | 'tickets' | 'decisionKey'> & { standalone?: boolean; ref?: string | null | undefined };

export function sameDecision(a: DecisionLike, b: DecisionLike): boolean {
  const keyA = decisionKeyOf(a.decisionKey);
  const keyB = decisionKeyOf(b.decisionKey);
  if (a.standalone === true || b.standalone === true) return a.standalone === true && b.standalone === true && (a.ref ?? '') !== '' && a.ref === b.ref;
  if (keyA !== '' && keyB !== '') return keyA === keyB;
  if (a.tickets.some((id) => b.tickets.includes(id))) return true;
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
    ts: String(row['ts']),
    kind: String(row['kind']) as QueueKind,
    ref: row['ref'] === null ? null : String(row['ref']),
    text: String(row['text']),
    send: parseSend(row['send_state']),
    tickets: tickets === '' ? [] : tickets.split(','),
    decisionKey: String(row['decision_key'] ?? ''),
    state: String(row['state']),
    standalone: Number(row['standalone'] ?? 0) === 1,
    messageId: row['message_id'] === null ? null : Number(row['message_id']),
  };
}

function items(db: DatabaseSync, where: string, ...params: (string | number)[]): ItemRow[] {
  return db.prepare(`SELECT id, ts, kind, ref, text, send_state, tickets, decision_key, state, standalone, message_id FROM decision_queue WHERE ${where} ORDER BY id`).all(...params).map(toItem);
}

function setState(db: DatabaseSync, id: number, state: string, messageId?: number | null): void {
  if (messageId === undefined) db.prepare('UPDATE decision_queue SET state = ? WHERE id = ?').run(state, id);
  else db.prepare('UPDATE decision_queue SET state = ?, message_id = ? WHERE id = ?').run(state, messageId, id);
}

function summaryRow(db: DatabaseSync): SummaryRow | undefined {
  const row = db.prepare('SELECT message_id, ts, text, buttons, answered, lead, lead_ref, unsent, news_through FROM decision_summary WHERE id = 1').get();
  if (row === undefined) return undefined;
  return { messageId: row['message_id'] === null ? null : Number(row['message_id']), ts: String(row['ts']), text: String(row['text']), buttons: String(row['buttons']), answered: Number(row['answered']),
    lead: row['lead'] === null ? null : String(row['lead']), leadRef: row['lead_ref'] === null ? null : String(row['lead_ref']), unsent: Number(row['unsent']) === 1,
    newsThrough: row['news_through'] === null ? null : String(row['news_through']) };
}

function log(host: QueueHost, payload: Record<string, unknown>, kind: 'decision_queue' | 'error' = 'decision_queue'): void {
  appendEvent(host.db, host.redactor, { actor: QUEUE_ACTOR, kind, payload });
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function mustQueue(host: Pick<QueueHost, 'db' | 'overnight' | 'newsletter'>): boolean {
  if (host.newsletter || host.overnight()) return true;
  if (summaryRow(host.db) !== undefined) return true;
  const busy = host.db.prepare(`SELECT 1 FROM decision_queue WHERE ${DECISION_SQL} AND state IN ('waiting', 'shown') LIMIT 1`).get();
  return busy !== undefined;
}

function insert(db: DatabaseSync, now: Date, item: QueueItemInput, state: 'waiting' | 'shown' | 'logged', messageId: number | null): number {
  const result = db
    .prepare('INSERT INTO decision_queue (ts, kind, ref, text, send_state, tickets, decision_key, state, message_id, standalone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(now.toISOString(), item.kind, item.ref ?? null, item.text, JSON.stringify(item.send), [...item.tickets].sort().join(','), decisionKeyOf(item.decisionKey), state, messageId, item.standalone ? 1 : 0);
  return Number(result.lastInsertRowid);
}

export function markShown(host: Pick<QueueHost, 'db' | 'now'>, item: QueueItemInput, messageId: number | null): void {
  insert(host.db, host.now(), item, 'shown', messageId);
}

function keepInLog(host: QueueHost, item: Pick<QueueItemInput, 'ref' | 'text' | 'send' | 'tickets' | 'decisionKey'>): void {
  const id = insert(host.db, host.now(), { ...item, kind: 'job_report', standalone: false }, 'logged', null);
  log(host, { action: 'logged', item: id, kind: 'job_report', ref: item.ref ?? null });
}

function replaceOlder(host: QueueHost, older: ItemRow): void {
  setState(host.db, older.id, 'replaced');
  if (older.standalone) keepInLog(host, { ...older, ref: older.ref ?? undefined });
}

function mergeQuestion(host: QueueHost, item: QueueItemInput): 'deduped' | undefined {
  const open = items(host.db, "kind = 'question' AND state IN ('waiting', 'shown')").filter((other) => sameDecision(other, item));
  const shown = open.find((other) => other.state === 'shown');
  if (shown !== undefined) {
    log(host, { action: 'deduped', ref: item.ref ?? null, open: shown.id });
    if (item.standalone) keepInLog(host, item);
    return 'deduped';
  }
  for (const older of open) replaceOlder(host, older);
  if (open.length > 0) log(host, { action: 'replaced', items: open.map((older) => older.id) });
  return undefined;
}

export async function enqueue(host: QueueHost, item: QueueItemInput): Promise<'waiting' | 'deduped'> {
  if (item.kind === 'question' && mergeQuestion(host, item) === 'deduped') return 'deduped';
  if (item.kind === 'approval_request' && item.ref !== undefined) {
    const same = items(host.db, "kind = 'approval_request' AND ref = ? AND state IN ('waiting', 'shown')", item.ref);
    const shown = same.find((other) => other.state === 'shown');
    if (shown !== undefined) {
      log(host, { action: 'deduped', ref: item.ref, open: shown.id });
      return 'deduped';
    }
    for (const older of same) setState(host.db, older.id, 'replaced');
    if (same.length > 0) log(host, { action: 'replaced', items: same.map((older) => older.id) });
  }
  const id = insert(host.db, host.now(), item, 'waiting', null);
  log(host, { action: 'queued', item: id, kind: item.kind, ref: item.ref ?? null });
  await refreshSummary(host);
  return 'waiting';
}

export async function logEntry(host: QueueHost, item: QueueItemInput): Promise<'logged'> {
  const id = insert(host.db, host.now(), item, 'logged', null);
  log(host, { action: 'logged', item: id, kind: item.kind, ref: item.ref ?? null });
  await refreshSummary(host, { editOnly: true });
  return 'logged';
}

function logSince(db: DatabaseSync, now: Date): string {
  const viewStart = new Date(now.getTime() - LOG_VIEW_MS).toISOString();
  const opened = db.prepare('SELECT opened_at FROM decision_log_read WHERE id = 1').get();
  const openedAt = opened === undefined ? '' : String(opened['opened_at']);
  return openedAt > viewStart ? openedAt : viewStart;
}

export interface LogCounts {
  fresh: number;
  lastWeek: number;
}

export function logCounts(db: DatabaseSync, now: Date): LogCounts {
  const viewStart = new Date(now.getTime() - LOG_VIEW_MS).toISOString();
  const count = (since: string): number => Number(db.prepare(`SELECT COUNT(*) AS n FROM decision_queue WHERE ${LOG_SQL} AND ts > ?`).get(since)?.['n'] ?? 0);
  return { fresh: count(logSince(db, now)), lastWeek: count(viewStart) };
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function decisionLine(decisions: number, open: boolean, answered: number): string {
  const word = decisions === 1 ? 'decision' : 'decisions';
  if (open) return `${decisions} more ${word} after the open one.`;
  if (answered > 0) return `${decisions} ${word} left. Ready for next?`;
  return `${decisions} ${word} waiting.`;
}

function wantedSummary(db: DatabaseSync, now: Date, answered: number): { text: string; buttons: NoticeButton[] } | undefined {
  const decisions = items(db, `state = 'waiting' AND ${DECISION_SQL}`).length;
  if (decisions === 0) return undefined;
  const open = db.prepare(`SELECT 1 FROM decision_queue WHERE state = 'shown' AND ${DECISION_SQL} LIMIT 1`).get() !== undefined;
  const line = decisionLine(decisions, open, answered);
  return { text: line, buttons: [{ label: 'Ready', data: QUEUE_READY_DATA }, { label: 'Log', data: QUEUE_LOG_DATA }] };
}

async function tryEdit(host: QueueHost, row: SummaryRow, text: string, buttons: NoticeButton[]): Promise<boolean> {
  if (row.messageId === null || host.edit === undefined) return false;
  if (host.now().getTime() - Date.parse(row.ts) >= SUMMARY_EDIT_WINDOW_MS) return false;
  try {
    await host.edit(row.messageId, text, buttons);
    return true;
  } catch (cause) {
    if (/not modified/i.test(errorText(cause))) return true;
    log(host, { stage: 'decision_summary_edit', message: errorText(cause) }, 'error');
    return false;
  }
}

async function removeSummary(host: QueueHost, messageId: number): Promise<void> {
  try {
    if (host.remove === undefined) throw new Error('deleting is not available');
    await host.remove(messageId);
    log(host, { action: 'summary_deleted' });
  } catch (cause) {
    log(host, { stage: 'decision_summary_delete', message: errorText(cause) }, 'error');
  }
}

function dailyUpdate(db: DatabaseSync, now: Date, lead: string, answered: number): { text: string; buttons: NoticeButton[] } {
  const wanted = wantedSummary(db, now, answered);
  if (wanted !== undefined) return { text: `${lead}\n${wanted.text}`, buttons: wanted.buttons };
  return { text: lead, buttons: logCounts(db, now).lastWeek === 0 ? [] : [{ label: 'Log', data: QUEUE_LOG_DATA }] };
}

async function refreshDailyUpdate(host: QueueHost, row: SummaryRow, lead: string): Promise<void> {
  if (row.unsent) return;
  const { text, buttons } = dailyUpdate(host.db, host.now(), lead, row.answered);
  const encoded = JSON.stringify(buttons);
  if (row.text === text && row.buttons === encoded) return;
  if (!(await tryEdit(host, row, text, buttons))) return;
  host.db.prepare('UPDATE decision_summary SET text = ?, buttons = ? WHERE id = 1').run(text, encoded);
  log(host, { action: 'summary_edited' });
}

function dailyUpdateKey(ref: string | null): string {
  return `daily_update:${ref ?? ''}`;
}

async function sendDailyUpdate(host: QueueHost, row: SummaryRow, lead: string): Promise<'sent' | 'queued'> {
  const { text, buttons } = dailyUpdate(host.db, host.now(), lead, row.answered);
  const sent = await tryWithLimit(host.retries, {
    key: dailyUpdateKey(row.leadRef),
    lost: `the daily update: ${lead}`,
    limit: DAILY_UPDATE_LIMIT,
    isRetryable: (cause) => isSendFailure(cause) && cause.retryable,
    run: () => host.send(text, { silent: host.overnight(), layout: false, buttons }),
  });
  if (sent.kind === 'again') {
    log(host, { stage: 'daily_update_send', message: errorText(sent.cause), ...(sent.unsaid === undefined ? {} : { unsaid: sent.unsaid }) }, 'error');
    return 'queued';
  }
  if (sent.kind !== 'ok') {
    host.db.prepare('DELETE FROM decision_summary WHERE id = 1').run();
    throw sent.cause;
  }
  const ids = sent.value;
  const messageId = ids !== undefined && ids.length === 1 ? ids[0] ?? null : null;
  host.db.prepare('UPDATE decision_summary SET message_id = ?, ts = ?, text = ?, buttons = ?, unsent = 0 WHERE id = 1').run(messageId, host.now().toISOString(), text, JSON.stringify(buttons));
  host.recordSent('brief', row.leadRef ?? undefined, text, messageId);
  if (row.newsThrough !== null) host.db.prepare('UPDATE brief_news SET through = ? WHERE id = 1').run(row.newsThrough);
  log(host, { action: 'daily_update_sent' });
  return 'sent';
}

async function retireSummary(host: QueueHost, row: SummaryRow): Promise<void> {
  host.db.prepare('DELETE FROM decision_summary WHERE id = 1').run();
  if (row.lead !== null) forgetRetry(host.db, dailyUpdateKey(row.leadRef));
  if (row.messageId === null) return;
  if (row.lead === null) {
    await removeSummary(host, row.messageId);
    return;
  }
  try {
    await host.setButtons?.(row.messageId, []);
  } catch (cause) {
    if (!/not modified/i.test(errorText(cause))) log(host, { stage: 'daily_update_retire', message: errorText(cause) }, 'error');
  }
}

export function dailyUpdatePostedAt(db: DatabaseSync, ref: string): Date | undefined {
  const row = summaryRow(db);
  return row?.leadRef === ref ? new Date(row.ts) : undefined;
}

export interface NewsWindow {
  from: string;
  through: string;
}

export function deliveredNewsThrough(db: DatabaseSync): Date | undefined {
  const row = db.prepare('SELECT through FROM brief_news WHERE id = 1').get();
  return row === undefined ? undefined : new Date(String(row['through']));
}

export async function postDailyUpdate(host: QueueHost, update: { ref: string; lead: string; news?: NewsWindow | undefined }): Promise<'sent' | 'queued' | 'deduped'> {
  const previous = summaryRow(host.db);
  if (previous?.leadRef === update.ref) return 'deduped';
  if (previous !== undefined) await retireSummary(host, previous);
  if (update.news !== undefined) host.db.prepare('INSERT OR IGNORE INTO brief_news (id, through) VALUES (1, ?)').run(update.news.from);
  host.db
    .prepare("INSERT INTO decision_summary (id, message_id, ts, text, buttons, answered, lead, lead_ref, unsent, news_through) VALUES (1, NULL, ?, ?, '[]', 0, ?, ?, 1, ?)")
    .run(host.now().toISOString(), update.lead, update.lead, update.ref, update.news?.through ?? null);
  const row = summaryRow(host.db);
  return row === undefined ? 'queued' : sendDailyUpdate(host, row, update.lead);
}

async function sendSummary(host: QueueHost, wanted: { text: string; buttons: NoticeButton[] }): Promise<readonly number[] | void> {
  const sent = await tryWithLimit(host.keptRetries, {
    key: SUMMARY_RETRY_KEY,
    lost: `the note about waiting decisions: ${wanted.text}`,
    limit: SUMMARY_LIMIT,
    isRetryable: () => true,
    run: () => host.send(wanted.text, { silent: host.overnight(), layout: false, buttons: wanted.buttons }),
  });
  if (sent.kind !== 'ok') throw sent.cause;
  return sent.value;
}

export async function refreshSummary(host: QueueHost, options: { editOnly?: boolean; newsletter?: boolean } = {}): Promise<void> {
  const row = summaryRow(host.db);
  if (row !== undefined && row.lead !== null) {
    await refreshDailyUpdate(host, row, row.lead);
    return;
  }
  const wanted = wantedSummary(host.db, host.now(), row?.answered ?? 0);
  if (wanted === undefined) {
    forgetRetry(host.db, SUMMARY_RETRY_KEY);
    if (row === undefined) return;
    host.db.prepare('DELETE FROM decision_summary WHERE id = 1').run();
    if (row.messageId === null) return;
    if (await tryEdit(host, row, 'Decision queue clear.', [{ label: 'Log', data: QUEUE_LOG_DATA }])) log(host, { action: 'summary_cleared' });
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
  if (options.editOnly === true || (host.newsletter && options.newsletter !== true)) return;
  if (row?.messageId !== null && row?.messageId !== undefined) await removeSummary(host, row.messageId);
  host.db
    .prepare('INSERT INTO decision_summary (id, message_id, ts, text, buttons, answered) VALUES (1, NULL, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET message_id = NULL, ts = excluded.ts, text = excluded.text, buttons = excluded.buttons')
    .run(host.now().toISOString(), wanted.text, buttons, row?.answered ?? 0);
  const ids = await sendSummary(host, wanted);
  const messageId = ids !== undefined && ids.length === 1 ? ids[0] ?? null : null;
  host.db.prepare('UPDATE decision_summary SET message_id = ? WHERE id = 1').run(messageId);
  log(host, { action: 'summary_sent' });
}

const NEWSLETTER_HOUR = 8;
const NEWSLETTER_SETTLE_MINUTES = 5;
const NEWSLETTER_CUTOFF_HOUR = 9;

function localDay(at: Date, tz: string): number {
  const parts = localParts(at, tz);
  return Date.UTC(parts.year, parts.month - 1, parts.day);
}

function isDueToday(queuedAt: Date, now: Date, tz: string): boolean {
  return localDay(queuedAt, tz) < localDay(now, tz) || localParts(queuedAt, tz).hour < NEWSLETTER_CUTOFF_HOUR;
}

function briefStillDue(host: QueueHost, now: Date): boolean {
  const today = localDay(now, host.tz);
  return listJobs(host.db, true).some((job) => {
    if (job.kind !== 'brief' && job.kind !== 'digest') return false;
    try {
      const fireAt = latestFireAtOrBefore(parseSchedule(job.schedule), now, host.tz);
      if (fireAt === undefined || localDay(fireAt, host.tz) !== today) return false;
      return job.lastFireAt === undefined || Date.parse(job.lastFireAt) < fireAt.getTime();
    } catch (cause) {
      log(host, { stage: 'daily_update_schedule', message: errorText(cause) }, 'error');
      return false;
    }
  });
}

function postedToday(row: SummaryRow, now: Date, tz: string): boolean {
  const postedAt = new Date(row.ts);
  if (localDay(postedAt, tz) !== localDay(now, tz)) return false;
  return row.lead !== null || (row.messageId !== null && localParts(postedAt, tz).hour >= NEWSLETTER_HOUR);
}

export async function postSummaryIfDue(host: QueueHost): Promise<void> {
  const row = summaryRow(host.db);
  if (row !== undefined && row.unsent && row.lead !== null) {
    await sendDailyUpdate(host, row, row.lead);
    return;
  }
  const now = host.now();
  const { hour, minute } = localParts(now, host.tz);
  if (hour < NEWSLETTER_HOUR || (hour === NEWSLETTER_HOUR && minute < NEWSLETTER_SETTLE_MINUTES)) return;
  if (briefStillDue(host, now)) return;
  const rows = host.db.prepare(`SELECT ts FROM decision_queue WHERE state = 'waiting' AND ${DECISION_SQL}`).all();
  if (!rows.some((item) => isDueToday(new Date(String(item['ts'])), now, host.tz))) return;
  if (row !== undefined) {
    if (postedToday(row, now, host.tz)) return;
    await retireSummary(host, row);
  }
  await refreshSummary(host, { newsletter: true });
}

async function showNext(host: QueueHost): Promise<void> {
  const next = items(host.db, `state = 'waiting' AND ${DECISION_SQL}`)[0];
  let messageId: number | null = null;
  if (next !== undefined) {
    const buttons = [...(next.send.buttons ?? []), ...walkButtons(host.db, next)];
    const ids = await host.send(next.text, { silent: false, ...next.send, buttons });
    messageId = ids?.at(-1) ?? null;
    host.recordSent(isDecisionKind(next.kind) ? next.kind : 'question', next.ref ?? undefined, next.text, ids?.length === 1 ? messageId : null);
  }
  const walked = items(host.db, 'walk_at IS NOT NULL');
  for (const open of items(host.db, "state = 'shown'")) setState(host.db, open.id, open.standalone && !hasOwnButtons(open) ? 'done' : 'skipped');
  host.db.prepare('UPDATE decision_queue SET walk_at = NULL WHERE walk_at IS NOT NULL').run();
  if (next !== undefined) {
    setState(host.db, next.id, 'shown', messageId);
    host.db.prepare('UPDATE decision_queue SET walk_at = ? WHERE id = ?').run(host.now().toISOString(), next.id);
    log(host, { action: 'shown', item: next.id });
  }
  await refreshSummary(host);
  for (const item of walked) await dropWalkButton(host, item);
}

export async function walkOnFrom(host: QueueHost, messageId: number): Promise<void> {
  const current = items(host.db, 'walk_at IS NOT NULL AND message_id = ?', messageId).length > 0;
  if (current) await showNext(host);
  else await refreshSummary(host);
}

export function isQueueNextTap(data: string): boolean {
  return NEXT_TAP_PATTERN.test(data);
}

function hasOwnButtons(item: ItemRow): boolean {
  return (item.send.buttons ?? []).length > 0;
}

function moreAfter(db: DatabaseSync, itemId: number): boolean {
  return items(db, `state = 'waiting' AND id != ? AND ${DECISION_SQL}`, itemId).length > 0;
}

function walkButtons(db: DatabaseSync, item: ItemRow): NoticeButton[] {
  const data = `${QUEUE_NEXT_DATA}:${item.id}`;
  if (moreAfter(db, item.id)) return [{ label: NEXT_LABEL, data }];
  return hasOwnButtons(item) ? [] : [{ label: DONE_LABEL, data }];
}

export function walkButtonsOn(db: DatabaseSync, messageId: number): NoticeButton[] {
  const item = items(db, 'walk_at IS NOT NULL AND message_id = ?', messageId)[0];
  return item === undefined ? [] : walkButtons(db, item);
}

export function pausedWalkButtons(db: DatabaseSync, now: Date): NoticeButton[] {
  const since = new Date(now.getTime() - WALK_PAUSE_MS).toISOString();
  const last = items(db, 'walk_at >= ?', since).at(-1);
  if (last === undefined || items(db, `state = 'shown' AND ${DECISION_SQL}`).length > 0 || !moreAfter(db, last.id)) return [];
  return [{ label: NEXT_LABEL, data: QUEUE_NEXT_DATA }];
}

async function dropWalkButton(host: QueueHost, item: ItemRow): Promise<void> {
  const tapped = item.state === 'answered' && hasOwnButtons(item);
  if (tapped || item.messageId === null || host.setButtons === undefined) return;
  try {
    await host.setButtons(item.messageId, item.state === 'shown' ? item.send.buttons ?? [] : []);
  } catch (cause) {
    if (!/not modified/i.test(errorText(cause))) log(host, { stage: 'decision_walk_buttons', message: errorText(cause) }, 'error');
  }
}

async function handleNextTap(host: QueueHost, itemId: string | undefined): Promise<void> {
  const open = items(host.db, `state = 'shown' AND ${DECISION_SQL}`);
  if (open.length > 0 && !open.some((item) => String(item.id) === itemId)) {
    log(host, { action: 'next_stale', item: itemId ?? null });
    return;
  }
  await showNext(host);
}

function pad(value: number): string {
  return String(value).padStart(TWO_DIGITS, '0');
}

function ownerOf(entry: ItemRow): string {
  if (entry.tickets.length > 0) return `agent owns ${entry.tickets.join(', ')}`;
  return entry.kind === 'exception' ? 'ticket not filed yet, see the event log' : 'news';
}

function datedLines(entries: readonly ItemRow[], tz: string): string[] {
  const lines: string[] = [];
  let day = '';
  for (const entry of entries) {
    const parts = localParts(new Date(entry.ts), tz);
    const date = `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
    if (date !== day) lines.push('', date);
    day = date;
    lines.push(`${pad(parts.hour)}:${pad(parts.minute)} · ${ownerOf(entry)}: ${entry.text}`);
  }
  return lines;
}

function logText(entries: readonly ItemRow[], tz: string, fresh: number): string {
  if (entries.length === 0) return `Log: nothing in the last ${LOG_VIEW_DAYS} days.`;
  const lines = [`Log, last ${LOG_VIEW_DAYS} days, newest first. ${fresh} new since you last opened it.`, ...datedLines(entries.slice(0, LOG_SHOWN_MAX), tz)];
  const more = entries.length - LOG_SHOWN_MAX;
  if (more > 0) lines.push('', `${more} older ${more === 1 ? 'entry' : 'entries'} in the last ${LOG_VIEW_DAYS} days not shown.`);
  return lines.join('\n');
}

function shortText(text: string): string {
  return text.length <= VIEW_TEXT_LIMIT ? text : `${text.slice(0, VIEW_TEXT_LIMIT)}…`;
}

function markLogRead(host: QueueHost, now: Date): void {
  host.db.prepare('INSERT INTO decision_log_read (id, opened_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET opened_at = excluded.opened_at').run(now.toISOString());
}

async function showLog(host: QueueHost): Promise<void> {
  const now = host.now();
  const viewStart = new Date(now.getTime() - LOG_VIEW_MS).toISOString();
  const entries = items(host.db, `${LOG_SQL} AND ts >= ?`, viewStart).reverse();
  const text = logText(entries, host.tz, logCounts(host.db, now).fresh);
  const ids = await host.send(text, { silent: false, layout: false });
  host.recordSent('command_reply', undefined, text, ids !== undefined && ids.length === 1 ? ids[0] ?? null : null);
  markLogRead(host, now);
  log(host, { action: 'log_shown', entries: entries.length });
  await refreshSummary(host);
}

export async function handleQueueTap(host: QueueHost, data: string, messageId: number): Promise<boolean> {
  const next = NEXT_TAP_PATTERN.exec(data);
  if (next !== null) {
    await handleNextTap(host, next[1]);
    return true;
  }
  if (data !== QUEUE_READY_DATA && data !== QUEUE_LOG_DATA) return false;
  host.db.prepare("UPDATE decision_summary SET buttons = '[]' WHERE id = 1 AND message_id = ?").run(messageId);
  if (data === QUEUE_READY_DATA) await showNext(host);
  else await showLog(host);
  return true;
}

export function settleOpen(db: DatabaseSync, answer: { messageId: number } | { typed: true }): boolean {
  const settled = 'messageId' in answer
    ? items(db, "state = 'shown' AND message_id = ?", answer.messageId)
    : items(db, `state = 'shown' AND ${DECISION_SQL}`).filter((item) => !hasOwnButtons(item));
  for (const item of settled) setState(db, item.id, 'answered');
  if (settled.length > 0) db.prepare('UPDATE decision_summary SET answered = answered + ? WHERE id = 1').run(settled.length);
  return settled.length > 0;
}

export function withdrawQuestion(db: DatabaseSync, ref: string): boolean {
  const dropped = Number(db.prepare(`UPDATE decision_queue SET state = 'dropped' WHERE ref = ? AND state = 'waiting' AND ${DECISION_SQL}`).run(ref).changes);
  const withdrawn = Number(db.prepare(`UPDATE decision_queue SET state = 'withdrawn' WHERE ref = ? AND state IN ('shown', 'skipped') AND ${DECISION_SQL}`).run(ref).changes);
  return dropped + withdrawn > 0;
}

export function waitingAskRefs(db: DatabaseSync): string[] {
  return db.prepare("SELECT DISTINCT ref FROM decision_queue WHERE state IN ('waiting', 'skipped') AND ref LIKE 'ask:%'").all().map((row) => String(row['ref']));
}

const LISTED_TICKET = /^(?:To start it, type: )?start (\S+)/gm;
export const UNANSWERED_STATES = ['waiting', 'shown'] as const;
export const OPEN_STATES = [...UNANSWERED_STATES, 'skipped'] as const;

export function listedTickets(text: string): string[] {
  return [...text.matchAll(LISTED_TICKET)].map((match) => String(match[1]));
}

export function openListedTickets(db: DatabaseSync, ref: string, states: readonly string[]): string[] {
  const row = db.prepare(`SELECT text FROM decision_queue WHERE ref = ? AND state IN (${states.map(() => '?').join(', ')}) ORDER BY id DESC LIMIT 1`).get(ref, ...states);
  return listedTickets(String(row?.['text'] ?? ''));
}

export function openNoticeRefs(db: DatabaseSync): string[] {
  return db.prepare(`SELECT DISTINCT ref FROM decision_queue WHERE state IN ('waiting', 'shown', 'skipped') AND ref IS NOT NULL AND ref NOT LIKE 'ask:%' AND ${DECISION_SQL}`)
    .all().map((row) => String(row['ref']));
}

export interface QueueView {
  waiting: { text: string; tickets: string[] }[];
  logNew: number;
  open: { text: string; tickets: string[] }[];
}

export function queueView(db: DatabaseSync, now: Date): QueueView {
  const shorten = (item: ItemRow): { text: string; tickets: string[] } => ({ text: shortText(item.text), tickets: item.tickets });
  return {
    waiting: items(db, `state = 'waiting' AND ${DECISION_SQL}`).map(shorten),
    logNew: logCounts(db, now).fresh,
    open: items(db, `state = 'shown' AND ${DECISION_SQL}`).map(shorten),
  };
}

export const QUEUE_CLEARED_KIND = 'queue_cleared';

export interface QueueClearResult {
  alreadyCleared: boolean;
  logsMarkedRead: number;
  withdrawn: string[];
  kept: string[];
}

function isSettledQuestion(item: ItemRow, settled: ReadonlySet<string>): boolean {
  return item.kind === 'question' && item.tickets.length > 0 && item.tickets.every((ticket) => settled.has(ticket));
}

function keptLine(item: ItemRow): string {
  return `${item.kind}: ${item.tickets.length > 0 ? item.tickets.join(', ') : item.text.slice(0, VIEW_TEXT_LIMIT)}`;
}

export function clearQueueOnce(host: Pick<QueueHost, 'db' | 'redactor' | 'now'>, settled: ReadonlySet<string>): QueueClearResult {
  const { db, redactor } = host;
  const now = host.now();
  if (db.prepare('SELECT 1 AS hit FROM events WHERE kind = ? LIMIT 1').get(QUEUE_CLEARED_KIND) !== undefined) {
    return { alreadyCleared: true, logsMarkedRead: 0, withdrawn: [], kept: [] };
  }
  const logsMarkedRead = logCounts(db, now).fresh;
  db.prepare('INSERT OR REPLACE INTO decision_log_read (id, opened_at) VALUES (1, ?)').run(now.toISOString());
  const withdrawn: string[] = [];
  const kept: string[] = [];
  for (const item of items(db, `state IN ('waiting', 'shown', 'skipped') AND ${DECISION_SQL}`)) {
    if (!isSettledQuestion(item, settled)) {
      kept.push(keptLine(item));
      continue;
    }
    setState(db, item.id, item.state === 'waiting' ? 'dropped' : 'withdrawn');
    for (const data of [item.ref ?? '', ...(item.send.buttons ?? []).map((button) => button.data)]) recordWithdrawnButton(db, redactor, data);
    withdrawn.push(item.tickets.join(', '));
  }
  appendEvent(db, redactor, { actor: 'bullpen', kind: QUEUE_CLEARED_KIND, payload: { at: now.toISOString(), logsMarkedRead, withdrawn, kept } });
  return { alreadyCleared: false, logsMarkedRead, withdrawn, kept };
}
