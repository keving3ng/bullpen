import { layoutForPhone, phoneBubbles } from './messaging/phone-format.js';
import { SendFailure } from './messaging/send-failure.js';
import { isSeriesTap } from './messaging/ask-series.js';
import type { NewEvent } from './store/events.js';
import { isRecord } from './errors.js';
import { sleep } from './async.js';

/** A text message from Kevin (already past the owner gate). */
export interface OwnerMessage {
  text: string;
  /** Telegram's message_id, kept for the audit trail of directives created from this message. */
  messageId: number;
  /** Set when the message stands for Kevin's tap on an ask_kevin button: the ask event and option index (BULLPEN-66). */
  askTap?: { eventId: number; optionIndex: number };
  /**
   * BULLPEN-88: the text is a transcript of a voice message. It may be misheard, so it never counts as Kevin's
   * typed text for anything risky (isTypedByKevin).
   */
  voice?: boolean;
  /** BULLPEN-95: Kevin forwarded it, so the words are someone else's. Read only by capture. */
  forwarded?: boolean;
  /** BULLPEN-122: Kevin wrote it in a supergroup (Leon's project group), not in his private chat. */
  group?: GroupPlace;
}

/** BULLPEN-122: where in a supergroup a message was written (or where a tapped button was). */
export interface GroupPlace {
  chatId: number;
  /** The forum topic (message_thread_id); undefined in the General topic. */
  threadId?: number;
  /** The message_id this message replies to, when it is a reply (not the topic's own root). */
  replyTo?: number;
}

/** BULLPEN-122: a send to a supergroup topic instead of Kevin's private chat. */
export interface TelegramTarget {
  chatId: number;
  threadId?: number;
}

/** A voice message from Kevin (already past the owner gate), not yet downloaded. */
export interface OwnerVoice {
  fileId: string;
  messageId: number;
}

/** BULLPEN-95: a picture from Kevin (already past the owner gate), not yet downloaded. */
export interface OwnerPhoto {
  /** Undefined when every size Telegram offers is over MAX_PHOTO_BYTES. */
  fileId: string | undefined;
  messageId: number;
  caption: string;
  forwarded?: boolean;
}

/** Kevin tapped an inline button (already past the owner gate). `data` is the button's callback_data. */
export interface OwnerButtonTap {
  data: string;
  /** message_id of the message that carried the button. */
  messageId: number;
  /** BULLPEN-122: the button was on a message in a supergroup. */
  group?: GroupPlace;
}

/** One inline button. `data` must fit Telegram's 64-byte callback_data. */
export interface TelegramButton {
  label: string;
  data: string;
}

export interface TelegramOptions {
  token: string;
  ownerId: number;
  fetch: typeof fetch;
  onMessage: (message: OwnerMessage) => Promise<void>;
  /** Called for Kevin's voice messages only. Ignored when not set. */
  onVoice?: (voice: OwnerVoice) => Promise<void>;
  /** Called for Kevin's pictures only. Ignored when not set. */
  onPhoto?: (photo: OwnerPhoto) => Promise<void>;
  /** Called for Kevin's button taps only. Taps are ignored when it is not set. */
  onButton?: (tap: OwnerButtonTap) => Promise<void>;
  log: (e: NewEvent) => void;
  /** The wait after a failed poll; BULLPEN-215: it doubles with each failure in a row, up to a minute. */
  backoffMs?: number;
  now?: () => number;
  /** BULLPEN-55: waits before each retry of a failed sendMessage (one retry per entry). Tests pass zeros. */
  sendRetryDelaysMs?: readonly number[];
}

export interface TelegramSendOptions {
  /** Deliver without a sound or vibration (Telegram `disable_notification`). */
  silent?: boolean;
  /** Inline buttons, one per row, attached to the last bubble. */
  buttons?: TelegramButton[];
  /** Apply the phone layout (Leon-written text only). Code-written text is sent exactly as written. */
  layout?: boolean;
  /** Turn Telegram link previews off for this message (`link_preview_options.is_disabled`). */
  noLinkPreview?: boolean;
  /** BULLPEN-55: skip this many leading bubbles (already delivered by an earlier, partly failed send). */
  skipChunks?: number;
  /** BULLPEN-55: one try per bubble, no backoff (the notifier's resend of a queued notice). */
  noRetry?: boolean;
  /** BULLPEN-122: send to this group topic instead of Kevin's private chat. */
  target?: TelegramTarget;
}

export interface Telegram {
  pollOnce(): Promise<void>;
  /** Returns the message_id of each bubble this call delivered, in order (BULLPEN-100: kept so a stale message can be edited). */
  send(text: string, opts?: TelegramSendOptions): Promise<number[]>;
  /**
   * BULLPEN-100: replaces the text of one of the bot's own messages in Kevin's chat, or (BULLPEN-193) in `target`'s
   * group, with editMessageText, and sets its
   * buttons (none when `buttons` is empty or absent, so dead buttons go). One try. Throws on failure (status or error
   * name only, never the URL).
   */
  edit(messageId: number, text: string, buttons?: TelegramButton[], layout?: boolean, target?: TelegramTarget): Promise<void>;
  /** BULLPEN-174: deleteMessage on one of the bot's own messages in Kevin's chat. One try. Throws (status only) on failure. */
  remove(messageId: number): Promise<void>;
  /** The bytes of a file Kevin sent, held in memory only. Throws over `maxBytes` (message never carries the URL). */
  downloadFile(fileId: string, maxBytes: number): Promise<Uint8Array>;
  /** sendChatAction "typing" to Kevin's chat. Throws on failure (HTTP status or error name only, never the URL). */
  sendTyping(signal: AbortSignal): Promise<void>;
  /** BULLPEN-90: two or more PNGs as one album, `caption` on the first. Throws on failure (status or error name only, never the URL). */
  sendPhotos(caption: string, photos: readonly Uint8Array[], target?: TelegramTarget): Promise<void>;
  /** BULLPEN-122: createForumTopic in a supergroup; returns the new topic's message_thread_id. Throws (status only) on failure. */
  createTopic(chatId: number, name: string): Promise<number>;
  /** BULLPEN-124: setMyProfilePhoto (Bot API 9.4): the bot's own profile picture. Throws (status only) on failure. */
  setProfilePhoto(photo: Uint8Array): Promise<void>;
  /** BULLPEN-124: setChatPhoto on a group (the bot must be an admin there). Throws (status only) on failure. */
  setChatPhoto(chatId: number, photo: Uint8Array): Promise<void>;
  run(signal: AbortSignal): Promise<void>;
  lastPollOkAt(): number | undefined;
  /** BULLPEN-215: the last getUpdates failure (method and status or error name only), cleared by a good poll. */
  lastPollFailure(): string | undefined;
}

const API_BASE = 'https://api.telegram.org';
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const LONG_POLL_SECONDS = 50;
// The first poll after startup must not block, so lastPollOkAt() is set (and /readyz goes ready) immediately.
const INITIAL_POLL_TIMEOUT_S = 0;
const LONG_POLL_TIMEOUT_MS = 60_000;
const SEND_TIMEOUT_MS = 15_000;
/** A typing status is shown for ~5 s, so a slower sendChatAction is useless: give up and let the next refresh try. */
const TYPING_TIMEOUT_MS = 5_000;
const MAX_MESSAGE_LENGTH = 4096;
const DEFAULT_BACKOFF_MS = 5_000;
/** BULLPEN-55: a failed sendMessage is retried after 1 s, 3 s and 9 s (four tries) before the send fails. */
/** BULLPEN-53: a tap acknowledgement is retried quickly (about 2 s in all per step), with a 5 s timeout per try. */
const ACK_RETRY_DELAYS_MS: readonly number[] = [500, 1_500];
const ACK_TIMEOUT_MS = 5_000;
const ACK_MAX_WAIT_MS = 2_000;
export const DEFAULT_SEND_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000, 9_000];
/** Telegram's 429 `retry_after` is honoured up to this wait; a longer one fails the send (the notifier resends later). */
const MAX_RETRY_AFTER_MS = 30_000;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR = 500;
const ACTOR = 'telegram';
/** BULLPEN-57: this many getUpdates failures in a row raise one error; fewer are only (rate-limited) warnings. */
const POLL_FAILURES_BEFORE_ERROR = 3;
/** BULLPEN-57: at most one getUpdates warning per this long. */
const POLL_WARNING_INTERVAL_MS = 10 * 60_000;
/**
 * BULLPEN-215: the wait after a failed poll doubles with each failure in a row, up to this. Well under the self-check's
 * 5 min loop watch, so polling resumes within a minute of Telegram coming back.
 */
const MAX_POLL_BACKOFF_MS = 60_000;
const PRIVATE_CHAT = 'private';
/** BULLPEN-122: Leon's project group. Only Kevin's own messages and taps there pass the gate, like in his private chat. */
const SUPERGROUP_CHAT = 'supergroup';
export const MAX_CALLBACK_DATA_BYTES = 64;
/** Set on every poll: Telegram otherwise reuses the last list it was given, which may leave out button taps. */
const ALLOWED_UPDATES = encodeURIComponent(JSON.stringify(['message', 'callback_query']));

interface TelegramUpdate {
  updateId: number;
  senderId: number | undefined;
  chatType: string | undefined;
  text: string | undefined;
  messageId: number | undefined;
  /** The file_id of a voice message. */
  voiceFileId?: string;
  photo?: { fileId: string | undefined; caption: string };
  forwarded?: boolean;
  /** Set for a button tap (callback_query): its id and callback_data. */
  callback?: { id: string; data: string | undefined };
  /** The chat's id, thread and reply, for a group chat. */
  place?: GroupPlace;
}

/** The chat id, forum topic and replied-to message of a message (BULLPEN-122). */
function placeOf(message: Record<string, unknown>): GroupPlace | undefined {
  const chat = message['chat'];
  if (!isRecord(chat) || typeof chat['id'] !== 'number') return undefined;
  const place: GroupPlace = { chatId: chat['id'] };
  if (message['is_topic_message'] === true && typeof message['message_thread_id'] === 'number') place.threadId = message['message_thread_id'];
  const reply = message['reply_to_message'];
  // In a forum every message "replies" to its topic's first message: that is not a reply Kevin made.
  if (isRecord(reply) && typeof reply['message_id'] === 'number' && reply['message_id'] !== place.threadId) place.replyTo = reply['message_id'];
  return place;
}

/** A callback_query: the tapper is `from`; the chat and message are those of the message that carried the button. */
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

/** Telegram lists a photo's sizes smallest first: the largest one within the limit is taken. */
function parsePhoto(sizes: unknown, caption: unknown): { fileId: string | undefined; caption: string } | undefined {
  if (!Array.isArray(sizes) || sizes.length === 0) return undefined;
  const fits = sizes.filter(isRecord).filter((size) => typeof size['file_size'] !== 'number' || size['file_size'] <= MAX_PHOTO_BYTES);
  const fileId = fits.at(-1)?.['file_id'];
  return { fileId: typeof fileId === 'string' ? fileId : undefined, caption: typeof caption === 'string' ? caption : '' };
}

/** BULLPEN-122: design screenshots may be JPEG; the type is read from the bytes. */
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
  // A forwarded voice note is someone else speaking, not Kevin.
  const voiceFileId = message['forward_origin'] === undefined && isRecord(voice) && typeof voice['file_id'] === 'string' ? voice['file_id'] : undefined;
  const photo = parsePhoto(message['photo'], message['caption']);
  // BULLPEN-95: a message sent through an inline bot carries that bot's words, so it counts as forwarded.
  const forwarded = message['forward_origin'] !== undefined || message['forward_date'] !== undefined || message['via_bot'] !== undefined;
  const place = placeOf(message);
  return { updateId, senderId, chatType, text, messageId, ...(place === undefined ? {} : { place }), ...(voiceFileId === undefined ? {} : { voiceFileId }), ...(photo === undefined ? {} : { photo }), ...(forwarded ? { forwarded } : {}) };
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

/** A line cut into pieces of at most MAX_MESSAGE_LENGTH; an empty line is one empty piece. */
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

/** Phone layout, then one bubble per group of sections, each within Telegram's 4096-character limit. */
export function phoneChunks(text: string): string[] {
  const chunks = phoneBubbles(layoutForPhone(text)).flatMap((bubble) => splitMessage(bubble));
  return chunks.length > 0 ? chunks : splitMessage(text);
}

type Attempt<T> = { ok: true; value: T } | { ok: false; cause: unknown };

/** Runs `action`, returning its result or the thrown value, so a retry loop needs no nested try/catch. */
async function attempted<T>(action: () => Promise<T>): Promise<Attempt<T>> {
  try {
    return { ok: true, value: await action() };
  } catch (cause) {
    return { ok: false, cause };
  }
}

/** How long to wait before trying again, or undefined when the failure is final (not retryable, no delay left, or Telegram asks for too long). */
function retryWaitMs(cause: unknown, delayMs: number | undefined, maxRetryAfterMs: number): number | undefined {
  const retryAfterMs = cause instanceof TelegramApiError && cause.retryAfterS !== undefined ? cause.retryAfterS * 1000 : 0;
  if (!isRetryable(cause) || delayMs === undefined || retryAfterMs > maxRetryAfterMs) return undefined;
  return Math.max(delayMs, retryAfterMs);
}

function errorName(cause: unknown): string {
  return cause instanceof Error ? cause.name : 'UnknownError';
}

// Messages never contain the request URL: it embeds the bot token.
function describeFailure(method: string, cause: unknown): string {
  if (cause instanceof TelegramApiError) return cause.message;
  return `${method} failed: ${errorName(cause)}`;
}

/** BULLPEN-122: in failure messages, a 400 saying the forum topic is gone (deleted or closed). Read by isTopicGone. */
const TOPIC_GONE = 'topic gone';
const TOPIC_GONE_PATTERN = /thread not found|TOPIC_(?:DELETED|CLOSED|ID_INVALID)/i;

/** BULLPEN-122: true when a send failed because its group topic no longer exists or is closed. */
export function isTopicGone(error: unknown): boolean {
  return error instanceof Error && error.message.includes(`(${TOPIC_GONE})`);
}

class TelegramApiError extends Error {
  constructor(
    method: string,
    readonly status: number,
    /** Telegram's `parameters.retry_after` (seconds), when a 429 body carried one. */
    readonly retryAfterS?: number,
    topicGone = false,
  ) {
    super(`${method} failed: HTTP ${status}${topicGone ? ` (${TOPIC_GONE})` : ''}`);
    this.name = 'TelegramApiError';
  }
}

/** A network error, timeout, 429 or 5xx may pass on a later try; any other HTTP status (a 400 for bad text) never will. */
function isRetryable(cause: unknown): boolean {
  if (cause instanceof TelegramApiError) return cause.status === HTTP_TOO_MANY_REQUESTS || cause.status >= HTTP_SERVER_ERROR;
  return true;
}

const HTTP_BAD_REQUEST = 400;

/** Telegram's error `description`, read only to tell a missing topic apart; '' when unreadable. Never logged. */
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

/** The group place of an update from a supergroup; undefined in the private chat. */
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
  // Tests pass zero send delays; the acknowledgement then waits none either.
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

  /** BULLPEN-57: a blip is a rate-limited warning; the failure that makes POLL_FAILURES_BEFORE_ERROR in a row is the one error. */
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
      const topicGone = response.status === HTTP_BAD_REQUEST && TOPIC_GONE_PATTERN.test(await descriptionOf(response));
      throw new TelegramApiError(method, response.status, retryAfterS, topicGone);
    }
    return response.json();
  }

  /**
   * BULLPEN-53: one Bot API POST, tried again after each of `ackRetryDelaysMs` while the failure is retryable. Short
   * waits: a tap blocks the poll loop, and Telegram stops accepting a callback answer after a few seconds.
   */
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

  /**
   * Best effort: stops the button's spinner and removes the buttons so a choice is tapped once. BULLPEN-53: each step is
   * retried on a network error, 429 or 5xx, and the buttons are removed even when the spinner could not be stopped.
   */
  async function acknowledgeTap(callbackId: string, messageId: number | undefined, chatId: number, data: string | undefined): Promise<void> {
    try {
      await postWithRetry('answerCallbackQuery', { callback_query_id: callbackId });
    } catch (cause) {
      logError(describeFailure('acknowledgeTap', cause));
    }
    // BULLPEN-183: a question series keeps its buttons: code edits the message to the next step, and if that fails the
    // step still showing must stay tappable.
    if (messageId === undefined || (data !== undefined && isSeriesTap(data))) return;
    try {
      await postWithRetry('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } });
    } catch (cause) {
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
    // The same gate for messages and taps: Kevin, in his private chat with the bot or (BULLPEN-122) in a supergroup.
    // Anyone else in the group, another bot or an anonymous admin (sent as the group) never passes.
    const chatAllowed = update.chatType === PRIVATE_CHAT || (update.chatType === SUPERGROUP_CHAT && update.place !== undefined);
    if (update.senderId !== opts.ownerId || !chatAllowed) {
      opts.log({ actor: ACTOR, kind: 'telegram_rejected', payload: { senderId: update.senderId } });
      return;
    }
    const group = groupOf(update);
    if (update.callback !== undefined) {
      await handleButton(update, update.callback);
      return;
    }
    // BULLPEN-122: in the group only text and taps count; a voice note or picture there is left alone.
    if (group !== undefined && update.text === undefined) return;
    if (update.voiceFileId !== undefined && update.messageId !== undefined) {
      try {
        await opts.onVoice?.({ fileId: update.voiceFileId, messageId: update.messageId });
      } catch (cause) {
        logError(`onVoice failed: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
      return;
    }
    if (update.photo !== undefined && update.messageId !== undefined) {
      try {
        await opts.onPhoto?.({ ...update.photo, messageId: update.messageId, ...(update.forwarded === true ? { forwarded: true } : {}) });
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
      await opts.onMessage({ text: update.text, messageId: update.messageId, ...(update.forwarded === true ? { forwarded: true } : {}), ...(group === undefined ? {} : { group }) });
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

  // Returns true when the poll succeeded; failures are logged, never thrown.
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

  /**
   * BULLPEN-55: a retryable failure is tried again after each of `sendRetryDelaysMs` (longer when a 429 asks for it,
   * up to MAX_RETRY_AFTER_MS). Each retry is logged. Throws the last failure (message only, never the URL).
   */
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
      for (let index = skip; index < chunks.length; index += 1) {
        const chunk = chunks[index] ?? '';
        const sendText = (text: string): Promise<number | undefined> => sendChunk(text, silent, index === chunks.length - 1 ? sendOptions?.buttons : undefined, sendOptions?.noLinkPreview === true, sendOptions?.noRetry === true ? [] : sendRetryDelaysMs, sendOptions?.target);
        const outcome = await sendPartOrReportIt(chunk, index, chunks.length, sendText);
        // Bubbles before `index` were delivered: a resend skips them.
        if (!outcome.ok) throw outcome.cause instanceof SendChunkError ? new SendFailure(outcome.cause.message, outcome.cause.retryable, index) : outcome.cause;
        if (outcome.value !== undefined) messageIds.push(outcome.value);
      }
      return messageIds;
    },
    async edit(messageId, rawText, buttons, layout, target) {
      // Laid out like the send (Leon-written kinds), and only ever one bubble: an edit replaces exactly one message.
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
        // Never the cause itself: a fetch error can carry the URL, which embeds the bot token.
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
      const media = photos.map((_, index) => ({ type: 'photo', media: `attach://photo${index}`, ...(index === 0 ? { caption } : {}) }));
      form.append('media', JSON.stringify(media));
      photos.forEach((photo, index) => {
        form.append(`photo${index}`, imageBlob(photo), `photo${index}.${isJpeg(photo) ? 'jpg' : 'png'}`);
      });
      try {
        await callApi('sendMediaGroup', '', { method: 'POST', body: form, signal: AbortSignal.timeout(SEND_TIMEOUT_MS * 4) });
      } catch (cause) {
        throw new Error(describeFailure('sendMediaGroup', cause));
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
