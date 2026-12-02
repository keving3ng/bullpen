import type { NewEvent } from './store/events.js';

/** A text message from Kevin (already past the owner gate). */
export interface OwnerMessage {
  text: string;
  /** Telegram's message_id, kept for the audit trail of directives created from this message. */
  messageId: number;
}

export interface TelegramOptions {
  token: string;
  ownerId: number;
  fetch: typeof fetch;
  onMessage: (message: OwnerMessage) => Promise<void>;
  log: (e: NewEvent) => void;
  backoffMs?: number;
  now?: () => number;
}

export interface TelegramSendOptions {
  /** Deliver without a sound or vibration (Telegram `disable_notification`). */
  silent?: boolean;
}

export interface Telegram {
  pollOnce(): Promise<void>;
  send(text: string, opts?: TelegramSendOptions): Promise<void>;
  run(signal: AbortSignal): Promise<void>;
  lastPollOkAt(): number | undefined;
}

const API_BASE = 'https://api.telegram.org';
const LONG_POLL_SECONDS = 50;
// The first poll after startup must not block, so lastPollOkAt() is set (and /readyz goes ready) immediately.
const INITIAL_POLL_TIMEOUT_S = 0;
const LONG_POLL_TIMEOUT_MS = 60_000;
const SEND_TIMEOUT_MS = 15_000;
const MAX_MESSAGE_LENGTH = 4096;
const DEFAULT_BACKOFF_MS = 5_000;
const ACTOR = 'telegram';
const PRIVATE_CHAT = 'private';

interface TelegramUpdate {
  updateId: number;
  senderId: number | undefined;
  chatType: string | undefined;
  text: string | undefined;
  messageId: number | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseUpdate(raw: unknown): TelegramUpdate | undefined {
  if (!isRecord(raw)) return undefined;
  const updateId = raw['update_id'];
  if (typeof updateId !== 'number') return undefined;
  const message = raw['message'];
  if (!isRecord(message)) return { updateId, senderId: undefined, chatType: undefined, text: undefined, messageId: undefined };
  const from = message['from'];
  const chat = message['chat'];
  const senderId = isRecord(from) && typeof from['id'] === 'number' ? from['id'] : undefined;
  const chatType = isRecord(chat) && typeof chat['type'] === 'string' ? chat['type'] : undefined;
  const text = typeof message['text'] === 'string' ? message['text'] : undefined;
  const messageId = typeof message['message_id'] === 'number' ? message['message_id'] : undefined;
  return { updateId, senderId, chatType, text, messageId };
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

export function splitMessage(text: string): string[] {
  const chunks: string[] = [];
  let current = '';
  const flush = (): void => {
    if (current.length > 0) chunks.push(current);
    current = '';
  };
  for (const line of text.split('\n')) {
    for (let start = 0; start < Math.max(line.length, 1); start += MAX_MESSAGE_LENGTH) {
      const piece = line.slice(start, start + MAX_MESSAGE_LENGTH);
      const joined = current.length === 0 ? piece : `${current}\n${piece}`;
      if (joined.length > MAX_MESSAGE_LENGTH) flush();
      current = current.length === 0 ? piece : `${current}\n${piece}`;
    }
  }
  flush();
  return chunks;
}

function errorName(cause: unknown): string {
  return cause instanceof Error ? cause.name : 'UnknownError';
}

// Messages never contain the request URL: it embeds the bot token.
function describeFailure(method: string, cause: unknown): string {
  if (cause instanceof TelegramApiError) return cause.message;
  return `${method} failed: ${errorName(cause)}`;
}

class TelegramApiError extends Error {
  constructor(method: string, status: number) {
    super(`${method} failed: HTTP ${status}`);
    this.name = 'TelegramApiError';
  }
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

export function createTelegram(opts: TelegramOptions): Telegram {
  const backoffMs = opts.backoffMs ?? DEFAULT_BACKOFF_MS;
  const now = opts.now ?? Date.now;
  let nextOffset = 0;
  let lastOkAt: number | undefined;
  let isFirstPoll = true;

  function logError(message: string): void {
    opts.log({ actor: ACTOR, kind: 'error', payload: { message } });
  }

  async function callApi(method: string, query: string, init: RequestInit): Promise<unknown> {
    const response = await opts.fetch(`${API_BASE}/bot${opts.token}/${method}${query}`, init);
    if (!response.ok) throw new TelegramApiError(method, response.status);
    return response.json();
  }

  async function handleUpdate(update: TelegramUpdate): Promise<void> {
    nextOffset = update.updateId + 1;
    if (update.senderId === undefined) return;
    if (update.senderId !== opts.ownerId || update.chatType !== PRIVATE_CHAT) {
      opts.log({ actor: ACTOR, kind: 'telegram_rejected', payload: { senderId: update.senderId } });
      return;
    }
    if (update.text === undefined) return;
    if (update.messageId === undefined) {
      logError('owner message without a numeric message_id; skipped');
      return;
    }
    try {
      await opts.onMessage({ text: update.text, messageId: update.messageId });
    } catch (cause) {
      logError(`onMessage failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  async function fetchUpdates(signal: AbortSignal | undefined): Promise<TelegramUpdate[]> {
    const timeout = AbortSignal.timeout(LONG_POLL_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const timeoutSeconds = isFirstPoll ? INITIAL_POLL_TIMEOUT_S : LONG_POLL_SECONDS;
    isFirstPoll = false;
    const query = `timeout=${timeoutSeconds}&offset=${nextOffset}`;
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
      logError(describeFailure('getUpdates', cause));
      return false;
    }
    lastOkAt = now();
    for (const update of updates) await handleUpdate(update);
    return true;
  }

  async function sendChunk(chunk: string, silent: boolean): Promise<void> {
    try {
      await callApi('sendMessage', '', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: opts.ownerId, text: chunk, disable_notification: silent }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
    } catch (cause) {
      throw new Error(describeFailure('sendMessage', cause));
    }
  }

  return {
    async pollOnce() {
      await poll(undefined);
    },
    async send(text, sendOptions) {
      const silent = sendOptions?.silent === true;
      for (const chunk of splitMessage(text)) await sendChunk(chunk, silent);
    },
    async run(signal) {
      while (!signal.aborted) {
        const ok = await poll(signal);
        if (!ok) await waitFor(backoffMs, signal);
      }
    },
    lastPollOkAt() {
      return lastOkAt;
    },
  };
}
