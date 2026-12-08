import { toWebEvent } from './events.js';
import type { WebEvent } from './events.js';
import { isRecord, numberField, stringField } from './read.js';

export const STREAM_PATH = '/api/stream';
export const INITIAL_BACKOFF_MS = 1_000;
export const MAX_BACKOFF_MS = 30_000;
const BACKOFF_FACTOR = 2;

export type StreamStatus = 'connecting' | 'live' | 'reconnecting';

export interface StreamHandlers {
  /** Sent first on every (re)connect: the newest event id; later events follow it. */
  onHello(lastId: number): void;
  onEvent(event: WebEvent): void;
  onStatus(status: StreamStatus): void;
}

/** The next reconnect delay: doubles from 1 s up to 30 s. */
export function nextBackoff(currentMs: number): number {
  return Math.min(MAX_BACKOFF_MS, currentMs * BACKOFF_FACTOR);
}

function streamUrl(): string {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}${STREAM_PATH}`;
}

/** The live event stream, reconnecting with backoff whenever it drops. */
export class StreamClient {
  private backoffMs = INITIAL_BACKOFF_MS;

  constructor(private readonly handlers: StreamHandlers) {}

  start(): void {
    this.connect();
  }

  private connect(): void {
    this.handlers.onStatus('connecting');
    const socket = new WebSocket(streamUrl());
    socket.addEventListener('message', (message) => this.handleMessage(message));
    socket.addEventListener('close', () => this.handleClose());
  }

  private handleMessage(message: MessageEvent): void {
    if (typeof message.data !== 'string') return;
    const parsed = parseJson(message.data);
    if (!isRecord(parsed)) return;
    const type = stringField(parsed, 'type');
    if (type === 'hello') return this.handleHello(numberField(parsed, 'lastId'));
    if (type !== 'event') return;
    const event = toWebEvent(parsed['event']);
    if (event !== undefined) this.handlers.onEvent(event);
  }

  private handleHello(lastId: number | undefined): void {
    this.backoffMs = INITIAL_BACKOFF_MS;
    this.handlers.onStatus('live');
    this.handlers.onHello(lastId ?? 0);
  }

  private handleClose(): void {
    this.handlers.onStatus('reconnecting');
    const delay = this.backoffMs;
    this.backoffMs = nextBackoff(this.backoffMs);
    window.setTimeout(() => this.connect(), delay);
  }
}

function parseJson(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return undefined;
  }
}
