import { layoutForPhone, phoneBubbles } from './messaging/phone-format.js';
import { SendFailure } from './messaging/send-failure.js';
import { isListedUndoTap } from './act-undo.js';
import { isSeriesTap } from './messaging/ask-series.js';
import { isQueueNextTap } from './messaging/decision-queue.js';
import type { NewEvent } from './store/events.js';
import { isRecord } from './errors.js';
import { sleep } from './async.js';

export interface OwnerMessage {
  text: string;
  messageId: number;
  sentAt?: string;
  askTap?: { eventId: number; optionIndex: number };
  voice?: boolean;
  forwarded?: boolean;
  group?: GroupPlace;
}

export interface GroupPlace {
  chatId: number;
  threadId?: number;
  replyTo?: number;
}

export interface TelegramTarget {
  chatId: number;
  threadId?: number;
}

export interface OwnerVoice {
  fileId: string;
  messageId: number;
  sentAt?: string;
}

export interface OwnerPhoto {
  fileId: string | undefined;
  sentAt?: string;
  messageId: number;
  caption: string;
  forwarded?: boolean;
}

export interface OwnerButtonTap {
  data: string;
  messageId: number;
  group?: GroupPlace;
}

export interface TelegramButton {
  label: string;
  data: string;
}

export interface TelegramOptions {
  token: string;
  ownerId: number;
  fetch: typeof fetch;
  onMessage: (message: OwnerMessage) => Promise<void>;
  onVoice?: (voice: OwnerVoice) => Promise<void>;
  onPhoto?: (photo: OwnerPhoto) => Promise<void>;
  onButton?: (tap: OwnerButtonTap) => Promise<void>;
  log: (e: NewEvent) => void;
  backoffMs?: number;
  now?: () => number;
  sendRetryDelaysMs?: readonly number[];
}

export interface TelegramSendOptions {
  silent?: boolean;
  buttons?: TelegramButton[];
  layout?: boolean;
  noLinkPreview?: boolean;
  skipChunks?: number;
  noRetry?: boolean;
  target?: TelegramTarget;
}

export interface Telegram {
  pollOnce(): Promise<void>;
  send(text: string, opts?: TelegramSendOptions): Promise<number[]>;
  edit(messageId: number, text: string, buttons?: TelegramButton[], layout?: boolean, target?: TelegramTarget): Promise<void>;
  setButtons(messageId: number, buttons: TelegramButton[]): Promise<void>;
  remove(messageId: number): Promise<void>;
  downloadFile(fileId: string, maxBytes: number): Promise<Uint8Array>;
  sendTyping(signal: AbortSignal): Promise<void>;
  sendPhotos(caption: string, photos: readonly Uint8Array[], target?: TelegramTarget): Promise<void>;
  createTopic(chatId: number, name: string): Promise<number>;
  setProfilePhoto(photo: Uint8Array): Promise<void>;
  setChatPhoto(chatId: number, photo: Uint8Array): Promise<void>;
  run(signal: AbortSignal): Promise<void>;
  lastPollOkAt(): number | undefined;
  lastPollFailure(): string | undefined;
}

const API_BASE = 'https://api.telegram.org';
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const LONG_POLL_SECONDS = 50;
const INITIAL_POLL_TIMEOUT_S = 0;
const LONG_POLL_TIMEOUT_MS = 60_000;
const SEND_TIMEOUT_MS = 15_000;
const TYPING_TIMEOUT_MS = 5_000;
const MAX_MESSAGE_LENGTH = 4096;
const DEFAULT_BACKOFF_MS = 5_000;
const ACK_RETRY_DELAYS_MS: readonly number[] = [500, 1_500];
const ACK_TIMEOUT_MS = 5_000;
const ACK_MAX_WAIT_MS = 2_000;
export const DEFAULT_SEND_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000, 9_000];
const MAX_RETRY_AFTER_MS = 30_000;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR = 500;
const ACTOR = 'telegram';
const POLL_FAILURES_BEFORE_ERROR = 3;
const POLL_WARNING_INTERVAL_MS = 10 * 60_000;
const MAX_POLL_BACKOFF_MS = 60_000;
const PRIVATE_CHAT = 'private';
const SUPERGROUP_CHAT = 'supergroup';
const MS_PER_SECOND = 1000;
export const MAX_CALLBACK_DATA_BYTES = 64;
const ALLOWED_UPDATES = encodeURIComponent(JSON.stringify(['message', 'callback_query']));

interface TelegramUpdate {
  updateId: number;
  senderId: number | undefined;
  chatType: string | undefined;
  text: string | undefined;
  messageId: number | undefined;
  voiceFileId?: string;
  sentAt?: string;
  photo?: { fileId: string | undefined; caption: string };
  forwarded?: boolean;
  callback?: { id: string; data: string | undefined };
  place?: GroupPlace;
}

function placeOf(message: Record<string, unknown>): GroupPlace | undefined {
  const chat = message['chat'];
  if (!isRecord(chat) || typeof chat['id'] !== 'number') return undefined;
  const place: GroupPlace = { chatId: chat['id'] };
  if (message['is_topic_message'] === true && typeof message['message_thread_id'] === 'number') place.threadId = message['message_thread_id'];
  const reply = message['reply_to_message'];
  if (isRecord(reply) && typeof reply['message_id'] === 'number' && reply['message_id'] !== place.threadId) place.replyTo = reply['message_id'];
  return place;
}

function parseCallback(updateId: number, query: Record<string, unknown>): TelegramUpdate | undefined {
  const id = query['id'];
  if (typeof id !== 'string') return undefined;
  const from = query['from'];
  const message = query['message'];
  const chat = isRecord(message) ? message['chat'] : undefined;
  const senderId = isRecord(from) && typeof from['id'] === 'number' ? from['id'] : undefined;
  const chatType = isRecord(chat) && typeof chat['type'] === 'string' ? chat['type'] : undefined;
  const messageId = isRecord(message) && typeof message['message_id'] === 'number' ? message['message_id'] : undefined;
  const data = typeof query['data'] === 'string' ? query['data'] : undefined;
  const place = isRecord(message) ? placeOf(message) : undefined;
  return { updateId, senderId, chatType, text: undefined, messageId, callback: { id, data }, ...(place === undefined ? {} : { place }) };
}

function parsePhoto(sizes: unknown, caption: unknown): { fileId: string | undefined; caption: string } | undefined {
  if (!Array.isArray(sizes) || sizes.length === 0) return undefined;
  const fits = sizes.filter(isRecord).filter((size) => typeof size['file_size'] !== 'number' || size['file_size'] <= MAX_PHOTO_BYTES);
  const fileId = fits.at(-1)?.['file_id'];
  return { fileId: typeof fileId === 'string' ? fileId : undefined, caption: typeof caption === 'string' ? caption : '' };
}

function isJpeg(photo: Uint8Array): boolean {
  return photo[0] === 0xff && photo[1] === 0xd8;
}

function imageBlob(photo: Uint8Array): Blob {
  return new Blob([Buffer.from(photo)], { type: isJpeg(photo) ? 'image/jpeg' : 'image/png' });
}

function parseUpdate(raw: unknown): TelegramUpdate | undefined {
  if (!isRecord(raw)) return undefined;
  const updateId = raw['update_id'];
  if (typeof updateId !== 'number') return undefined;
  const query = raw['callback_query'];
  if (isRecord(query)) return parseCallback(updateId, query) ?? { updateId, senderId: undefined, chatType: undefined, text: undefined, messageId: undefined };
  const message = raw['message'];
  if (!isRecord(message)) return { updateId, senderId: undefined, chatType: undefined, text: undefined, messageId: undefined };
  const from = message['from'];
  const chat = message['chat'];
  const senderId = isRecord(from) && typeof from['id'] === 'number' ? from['id'] : undefined;
  const chatType = isRecord(chat) && typeof chat['type'] === 'string' ? chat['type'] : undefined;
  const text = typeof message['text'] === 'string' ? message['text'] : undefined;
  const messageId = typeof message['message_id'] === 'number' ? message['message_id'] : undefined;
  const voice = message['voice'];
  const voiceFileId = message['forward_origin'] === undefined && isRecord(voice) && typeof voice['file_id'] === 'string' ? voice['file_id'] : undefined;
  const photo = parsePhoto(message['photo'], message['caption']);
  const forwarded = message['forward_origin'] !== undefined || message['forward_date'] !== undefined || message['via_bot'] !== undefined;
  const place = placeOf(message);
  const sentAt = typeof message['date'] === 'number' ? new Date(message['date'] * MS_PER_SECOND).toISOString() : undefined;
  return { updateId, senderId, chatType, text, messageId, ...(sentAt === undefined ? {} : { sentAt }), ...(place === undefined ? {} : { place }), ...(voiceFileId === undefined ? {} : { voiceFileId }), ...(photo === undefined ? {} : { photo }), ...(forwarded ? { forwarded } : {}) };
}

function parseUpdates(payload: unknown): TelegramUpdate[] {
  if (!isRecord(payload) || payload['ok'] !== true || !Array.isArray(payload['result'])) {
    throw new Error('getUpdates: malformed response');
  }
  const updates: TelegramUpdate[] = [];
  for (const raw of payload['result']) {
    const update = parseUpdate(raw);
    if (update) updates.push(update);
  }
  return updates;
}

function linePieces(line: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  do {
    const end = pieceEnd(line, start);
    pieces.push(line.slice(start, end));
    start = end;
  } while (start < line.length);
  return pieces;
}

function pieceEnd(line: string, start: number): number {
  const end = Math.min(start + MAX_MESSAGE_LENGTH, line.length);
  if (end === line.length || !isHighSurrogate(line.charCodeAt(end - 1))) return end;
  return end - 1;
}

const HIGH_SURROGATE_FIRST = 0xd800;
const HIGH_SURROGATE_LAST = 0xdbff;

function isHighSurrogate(code: number): boolean {
  return code >= HIGH_SURROGATE_FIRST && code <= HIGH_SURROGATE_LAST;
}

export function splitMessage(text: string): string[] {
  const chunks: string[] = [];
  let current = '';
  const flush = (): void => {
    if (current.length > 0) chunks.push(current);
    current = '';
  };
  for (const piece of text.split('\n').flatMap(linePieces)) {
    const joined = current.length === 0 ? piece : `${current}\n${piece}`;
    if (joined.length > MAX_MESSAGE_LENGTH) flush();
    current = current.length === 0 ? piece : `${current}\n${piece}`;
  }
  flush();
  return chunks;
}

export function phoneChunks(text: string): string[] {
  const chunks = phoneBubbles(layoutForPhone(text)).flatMap((bubble) => splitMessage(bubble));
  return chunks.length > 0 ? chunks : splitMessage(text);
}

type Attempt<T> = { ok: true; value: T } | { ok: false; cause: unknown };

async function attempted<T>(action: () => Promise<T>): Promise<Attempt<T>> {
  try {
    return { ok: true, value: await action() };
  } catch (cause) {
    return { ok: false, cause };
  }
}

function retryWaitMs(cause: unknown, delayMs: number | undefined, maxRetryAfterMs: number): number | undefined {
  const retryAfterMs = cause instanceof TelegramApiError && cause.retryAfterS !== undefined ? cause.retryAfterS * 1000 : 0;
  if (!isRetryable(cause) || delayMs === undefined || retryAfterMs > maxRetryAfterMs) return undefined;
  return Math.max(delayMs, retryAfterMs);
}

function errorName(cause: unknown): string {
  return cause instanceof Error ? cause.name : 'UnknownError';
}

function describeFailure(method: string, cause: unknown): string {
  if (cause instanceof TelegramApiError) return cause.message;
  const code = networkCode(cause);
  return `${method} failed: ${errorName(cause)}${code === undefined ? '' : ` (${code})`}`;
}

const NETWORK_CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/;

function networkCode(cause: unknown): string | undefined {
  const inner = cause instanceof Error ? cause.cause : undefined;
  const code = isRecord(inner) ? inner['code'] : undefined;
  return typeof code === 'string' && NETWORK_CODE_PATTERN.test(code) ? code : undefined;
}

function appendAlbum(form: FormData, caption: string, photos: readonly Uint8Array[]): void {
  form.append('media', JSON.stringify(photos.map((_, index) => ({ type: 'photo', media: `attach://photo${index}`, ...(index === 0 ? { caption } : {}) }))));
  photos.forEach((photo, index) => {
    form.append(`photo${index}`, imageBlob(photo), `photo${index}.${isJpeg(photo) ? 'jpg' : 'png'}`);
  });
}

const TOPIC_GONE = 'topic gone';
const TOPIC_GONE_PATTERN = /thread not found|TOPIC_(?:DELETED|CLOSED|ID_INVALID)/i;
const NOT_MODIFIED_PATTERN = /message is not modified/i;

export function isTopicGone(error: unknown): boolean {
  return error instanceof Error && error.message.includes(`(${TOPIC_GONE})`);
}

class TelegramApiError extends Error {
  constructor(
    method: string,
    readonly status: number,
    readonly retryAfterS?: number,
    topicGone = false,
    readonly notModified = false,
  ) {
    super(`${method} failed: HTTP ${status}${topicGone ? ` (${TOPIC_GONE})` : ''}`);
    this.name = 'TelegramApiError';
  }
}

function isRetryable(cause: unknown): boolean {
  if (cause instanceof TelegramApiError) return cause.status === HTTP_TOO_MANY_REQUESTS || cause.status >= HTTP_SERVER_ERROR;
  return true;
}

const HTTP_BAD_REQUEST = 400;

async function descriptionOf(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json();
    return isRecord(body) && typeof body['description'] === 'string' ? body['description'] : '';
  } catch {
    return '';
  }
}

async function retryAfterOf(response: Response): Promise<number | undefined> {
  try {
    const body: unknown = await response.json();
    const parameters = isRecord(body) ? body['parameters'] : undefined;
    const seconds = isRecord(parameters) ? parameters['retry_after'] : undefined;
    return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
  } catch {
    return undefined;
  }
}

class SendChunkError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
    this.name = 'SendChunkError';
  }
}

function isRefusal(cause: unknown): cause is SendChunkError {
  return cause instanceof SendChunkError && !cause.retryable;
}

function droppedPart(cause: unknown, total: number, index: number): SendFailure {
  if (!(cause instanceof SendChunkError)) throw cause;
  const failure = new SendFailure(cause.message, cause.retryable, index);
  if (total === 1 || cause.retryable) throw failure;
  return failure;
}

function refusedPartText(index: number, total: number): string {
  return `(Part ${index + 1} of ${total} of this message is missing: Telegram refused it.)`;
}

function waitFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done);
  });
}

function groupOf(update: TelegramUpdate): GroupPlace | undefined {
  return update.chatType === SUPERGROUP_CHAT ? update.place : undefined;
}

function targetFields(target: TelegramTarget | undefined, ownerId: number): Record<string, unknown> {
  if (target === undefined) return { chat_id: ownerId };
  return target.threadId === undefined ? { chat_id: target.chatId } : { chat_id: target.chatId, message_thread_id: target.threadId };
}

export function createTelegram(opts: TelegramOptions): Telegram {
  const backoffMs = opts.backoffMs ?? DEFAULT_BACKOFF_MS;
  const now = opts.now ?? Date.now;
  const sendRetryDelaysMs = opts.sendRetryDelaysMs ?? DEFAULT_SEND_RETRY_DELAYS_MS;
  const ackRetryDelaysMs = opts.sendRetryDelaysMs === undefined ? ACK_RETRY_DELAYS_MS : sendRetryDelaysMs;
  let nextOffset = 0;
  let lastOkAt: number | undefined;
  let isFirstPoll = true;
  let pollFailuresInARow = 0;
  let lastPollWarningAt: number | undefined;
  let lastPollFailure: string | undefined;

  function logError(message: string): void {
    opts.log({ actor: ACTOR, kind: 'error', payload: { message } });
  }

  function logPollFailure(message: string): void {
    pollFailuresInARow += 1;
    lastPollFailure = message;
    if (pollFailuresInARow === POLL_FAILURES_BEFORE_ERROR) {
      logError(`${message} (${pollFailuresInARow} polls in a row)`);
      return;
    }
    const at = now();
    if (lastPollWarningAt !== undefined && at - lastPollWarningAt < POLL_WARNING_INTERVAL_MS) return;
    lastPollWarningAt = at;
    opts.log({ actor: ACTOR, kind: 'warn', payload: { message } });
  }

  async function callApi(method: string, query: string, init: RequestInit): Promise<unknown> {
    const response = await opts.fetch(`${API_BASE}/bot${opts.token}/${method}${query}`, init);
    if (!response.ok) {
      const retryAfterS = response.status === HTTP_TOO_MANY_REQUESTS ? await retryAfterOf(response) : undefined;
      const refusal = response.status === HTTP_BAD_REQUEST ? await descriptionOf(response) : '';
      throw new TelegramApiError(method, response.status, retryAfterS, TOPIC_GONE_PATTERN.test(refusal), NOT_MODIFIED_PATTERN.test(refusal));
    }
    return response.json();
  }

  async function postWithRetry(method: string, body: Record<string, unknown>): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      const outcome = await attempted(() => callApi(method, '', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(ACK_TIMEOUT_MS) }));
      if (outcome.ok) return;
      const waitMs = retryWaitMs(outcome.cause, ackRetryDelaysMs[attempt], ACK_MAX_WAIT_MS);
      if (waitMs === undefined) throw outcome.cause;
      logError(`${describeFailure(method, outcome.cause)}; retry ${attempt + 1} of ${ackRetryDelaysMs.length} in ${waitMs} ms`);
      await sleep(waitMs);
    }
  }

  async function acknowledgeTap(callbackId: string, messageId: number | undefined, chatId: number, data: string | undefined): Promise<void> {
    try {
      await postWithRetry('answerCallbackQuery', { callback_query_id: callbackId });
    } catch (cause) {
      logError(describeFailure('acknowledgeTap', cause));
    }
    if (messageId === undefined || (data !== undefined && (isSeriesTap(data) || isQueueNextTap(data) || isListedUndoTap(data)))) return;
    try {
      await postWithRetry('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } });
    } catch (cause) {
      if (cause instanceof TelegramApiError && cause.notModified) return;
      logError(describeFailure('acknowledgeTap', cause));
    }
  }

  async function handleButton(update: TelegramUpdate, callback: { id: string; data: string | undefined }): Promise<void> {
    const group = groupOf(update);
    await acknowledgeTap(callback.id, update.messageId, group?.chatId ?? opts.ownerId, callback.data);
    if (opts.onButton === undefined || callback.data === undefined || update.messageId === undefined) return;
    try {
      await opts.onButton({ data: callback.data, messageId: update.messageId, ...(group === undefined ? {} : { group }) });
    } catch (cause) {
      logError(`onButton failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  async function handleUpdate(update: TelegramUpdate): Promise<void> {
    nextOffset = update.updateId + 1;
    if (update.senderId === undefined) return;
    const chatAllowed = update.chatType === PRIVATE_CHAT || (update.chatType === SUPERGROUP_CHAT && update.place !== undefined);
    if (update.senderId !== opts.ownerId || !chatAllowed) {
      opts.log({ actor: ACTOR, kind: 'telegram_rejected', payload: { senderId: update.senderId } });
      return;
    }
    const group = groupOf(update);
    const sent = update.sentAt === undefined ? {} : { sentAt: update.sentAt };
    if (update.callback !== undefined) {
      await handleButton(update, update.callback);
      return;
    }
    if (group !== undefined && update.text === undefined) return;
    if (update.voiceFileId !== undefined && update.messageId !== undefined) {
      try {
        await opts.onVoice?.({ fileId: update.voiceFileId, messageId: update.messageId, ...sent });
      } catch (cause) {
        logError(`onVoice failed: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
      return;
    }
    if (update.photo !== undefined && update.messageId !== undefined) {
      try {
        await opts.onPhoto?.({ ...update.photo, messageId: update.messageId, ...sent, ...(update.forwarded === true ? { forwarded: true } : {}) });
      } catch (cause) {
        logError(`onPhoto failed: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
      return;
    }
    if (update.text === undefined) return;
    if (update.messageId === undefined) {
      logError('owner message without a numeric message_id; skipped');
      return;
    }
    try {
      await opts.onMessage({ text: update.text, messageId: update.messageId, ...sent, ...(update.forwarded === true ? { forwarded: true } : {}), ...(group === undefined ? {} : { group }) });
    } catch (cause) {
      logError(`onMessage failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  async function fetchUpdates(signal: AbortSignal | undefined): Promise<TelegramUpdate[]> {
    const timeout = AbortSignal.timeout(LONG_POLL_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const timeoutSeconds = isFirstPoll ? INITIAL_POLL_TIMEOUT_S : LONG_POLL_SECONDS;
    isFirstPoll = false;
    const query = `timeout=${timeoutSeconds}&offset=${nextOffset}&allowed_updates=${ALLOWED_UPDATES}`;
    const payload = await callApi('getUpdates', `?${query}`, { method: 'GET', signal: combined });
    return parseUpdates(payload);
  }

  async function poll(signal: AbortSignal | undefined): Promise<boolean> {
    let updates: TelegramUpdate[];
    try {
      updates = await fetchUpdates(signal);
    } catch (cause) {
      if (signal?.aborted) return true;
      logPollFailure(describeFailure('getUpdates', cause));
      return false;
    }
    pollFailuresInARow = 0;
    lastPollFailure = undefined;
    lastOkAt = now();
    for (const update of updates) await handleUpdate(update);
    return true;
  }

  async function sendChunkOnce(body: Record<string, unknown>): Promise<number | undefined> {
    const payload = await callApi('sendMessage', '', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    const result = isRecord(payload) ? payload['result'] : undefined;
    return isRecord(result) && typeof result['message_id'] === 'number' ? result['message_id'] : undefined;
  }

  function inlineKeyboard(buttons: TelegramButton[] | undefined): { inline_keyboard: { text: string; callback_data: string }[][] } {
    return { inline_keyboard: (buttons ?? []).map((button) => [{ text: button.label, callback_data: button.data }]) };
  }

  async function sendChunk(chunk: string, silent: boolean, buttons: TelegramButton[] | undefined, noLinkPreview: boolean, retryDelaysMs: readonly number[], target: TelegramTarget | undefined): Promise<number | undefined> {
    const body: Record<string, unknown> = { ...targetFields(target, opts.ownerId), text: chunk, disable_notification: silent };
    if (noLinkPreview) body['link_preview_options'] = { is_disabled: true };
    if (buttons !== undefined && buttons.length > 0) {
      body['reply_markup'] = inlineKeyboard(buttons);
    }
    for (let attempt = 0; ; attempt += 1) {
      const outcome = await attempted(() => sendChunkOnce(body));
      if (outcome.ok) return outcome.value;
      const message = describeFailure('sendMessage', outcome.cause);
      const waitMs = retryWaitMs(outcome.cause, retryDelaysMs[attempt], MAX_RETRY_AFTER_MS);
      if (waitMs === undefined) throw new SendChunkError(message, isRetryable(outcome.cause));
      logError(`${message}; retry ${attempt + 1} of ${retryDelaysMs.length} in ${waitMs} ms`);
      await sleep(waitMs);
    }
  }

  async function sendPartOrReportIt(chunk: string, index: number, total: number, sendText: (text: string) => Promise<number | undefined>): Promise<Attempt<number | undefined>> {
    const outcome = await attempted(() => sendText(chunk));
    if (outcome.ok || total === 1 || !isRefusal(outcome.cause)) return outcome;
    logError(`${outcome.cause.message}; part ${index + 1} of ${total} refused, the other parts still go out`);
    const reported = await attempted(() => sendText(refusedPartText(index, total)));
    return reported.ok || !isRefusal(reported.cause) ? reported : outcome;
  }

  return {
    async pollOnce() {
      await poll(undefined);
    },
    async send(text, sendOptions) {
      const silent = sendOptions?.silent === true;
      for (const button of sendOptions?.buttons ?? []) {
        if (Buffer.byteLength(button.data) > MAX_CALLBACK_DATA_BYTES) throw new Error(`button data over ${MAX_CALLBACK_DATA_BYTES} bytes`);
      }
      const chunks = sendOptions?.layout === true ? phoneChunks(text) : splitMessage(text);
      const skip = Math.max(0, Math.floor(sendOptions?.skipChunks ?? 0));
      const messageIds: number[] = [];
      let dropped: SendFailure | undefined;
      for (let index = skip; index < chunks.length; index += 1) {
        const chunk = chunks[index] ?? '';
        const sendText = (text: string): Promise<number | undefined> => sendChunk(text, silent, index === chunks.length - 1 ? sendOptions?.buttons : undefined, sendOptions?.noLinkPreview === true, sendOptions?.noRetry === true ? [] : sendRetryDelaysMs, sendOptions?.target);
        const outcome = await sendPartOrReportIt(chunk, index, chunks.length, sendText);
        if (!outcome.ok) {
          const failure = droppedPart(outcome.cause, chunks.length, index);
          dropped ??= failure;
          continue;
        }
        if (outcome.value !== undefined) messageIds.push(outcome.value);
      }
      if (dropped !== undefined) throw dropped;
      return messageIds;
    },
    async edit(messageId, rawText, buttons, layout, target) {
      const chunks = layout === true ? phoneChunks(rawText) : splitMessage(rawText);
      const text = chunks[0] ?? '';
      if (chunks.length !== 1) throw new Error('editMessageText: text does not fit one message');
      for (const button of buttons ?? []) {
        if (Buffer.byteLength(button.data) > MAX_CALLBACK_DATA_BYTES) throw new Error(`button data over ${MAX_CALLBACK_DATA_BYTES} bytes`);
      }
      const body = { chat_id: target?.chatId ?? opts.ownerId, message_id: messageId, text, reply_markup: inlineKeyboard(buttons) };
      try {
        await callApi('editMessageText', '', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
      } catch (cause) {
        throw new Error(describeFailure('editMessageText', cause));
      }
    },
    async setButtons(messageId, buttons) {
      try {
        await callApi('editMessageReplyMarkup', '', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: opts.ownerId, message_id: messageId, reply_markup: inlineKeyboard(buttons) }), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
      } catch (cause) {
        throw new Error(describeFailure('editMessageReplyMarkup', cause));
      }
    },
    async remove(messageId) {
      try {
        await callApi('deleteMessage', '', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: opts.ownerId, message_id: messageId }), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
      } catch (cause) {
        throw new Error(describeFailure('deleteMessage', cause));
      }
    },
    async downloadFile(fileId, maxBytes) {
      try {
        const payload = await callApi('getFile', `?file_id=${encodeURIComponent(fileId)}`, { method: 'GET', signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
        const result = isRecord(payload) ? payload['result'] : undefined;
        const path = isRecord(result) ? result['file_path'] : undefined;
        if (typeof path !== 'string' || !/^[\w./-]+$/.test(path) || path.includes('..')) throw new Error('no usable file path');
        const response = await opts.fetch(`${API_BASE}/file/bot${opts.token}/${path}`, { signal: AbortSignal.timeout(LONG_POLL_TIMEOUT_MS) });
        if (!response.ok) throw new TelegramApiError('download', response.status);
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length > maxBytes) throw new Error('file too large');
        return bytes;
      } catch (cause) {
        throw new Error(describeFailure('downloadFile', cause));
      }
    },
    async sendTyping(signal) {
      await callApi('sendChatAction', '', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: opts.ownerId, action: 'typing' }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(TYPING_TIMEOUT_MS)]),
      });
    },
    async sendPhotos(caption, photos, target) {
      const form = new FormData();
      for (const [key, value] of Object.entries(targetFields(target, opts.ownerId))) form.append(key, String(value));
      const only = photos.length === 1 ? photos[0] : undefined;
      const method = only === undefined ? 'sendMediaGroup' : 'sendPhoto';
      if (only !== undefined) {
        form.append('caption', caption);
        form.append('photo', imageBlob(only), `photo.${isJpeg(only) ? 'jpg' : 'png'}`);
      } else {
        appendAlbum(form, caption, photos);
      }
      try {
        await callApi(method, '', { method: 'POST', body: form, signal: AbortSignal.timeout(SEND_TIMEOUT_MS * 4) });
      } catch (cause) {
        throw new Error(describeFailure(method, cause));
      }
    },
    async createTopic(chatId, name) {
      try {
        const payload = await callApi('createForumTopic', '', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, name }), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
        const result = isRecord(payload) ? payload['result'] : undefined;
        const threadId = isRecord(result) ? result['message_thread_id'] : undefined;
        if (typeof threadId !== 'number') throw new Error('no message_thread_id');
        return threadId;
      } catch (cause) {
        throw new Error(describeFailure('createForumTopic', cause));
      }
    },
    async setProfilePhoto(photo) {
      const form = new FormData();
      form.append('photo', JSON.stringify({ type: 'static', photo: 'attach://portrait' }));
      form.append('portrait', imageBlob(photo), `portrait.${isJpeg(photo) ? 'jpg' : 'png'}`);
      try {
        await callApi('setMyProfilePhoto', '', { method: 'POST', body: form, signal: AbortSignal.timeout(SEND_TIMEOUT_MS * 4) });
      } catch (cause) {
        throw new Error(describeFailure('setMyProfilePhoto', cause));
      }
    },
    async setChatPhoto(chatId, photo) {
      const form = new FormData();
      form.append('chat_id', String(chatId));
      form.append('photo', imageBlob(photo), `photo.${isJpeg(photo) ? 'jpg' : 'png'}`);
      try {
        await callApi('setChatPhoto', '', { method: 'POST', body: form, signal: AbortSignal.timeout(SEND_TIMEOUT_MS * 4) });
      } catch (cause) {
        throw new Error(describeFailure('setChatPhoto', cause));
      }
    },
    async run(signal) {
      while (!signal.aborted) {
        const ok = await poll(signal);
        if (!ok) await waitFor(Math.min(backoffMs * 2 ** Math.min(Math.max(pollFailuresInARow - 1, 0), 16), MAX_POLL_BACKOFF_MS), signal);
      }
    },
    lastPollOkAt() {
      return lastOkAt;
    },
    lastPollFailure() {
      return lastPollFailure;
    },
  };
}
