import { toWebEvent } from './events.js';
import type { WebEvent } from './events.js';
import { isRecord, numberField, stringField } from './read.js';

export const STREAM_PATH = '/api/stream';
/** The server closes a stream whose session expired or was deleted with this code (src/web/stream.ts). */
export const SESSION_ENDED_CLOSE_CODE = 4401;
export const INITIAL_BACKOFF_MS = 1_000;
export const MAX_BACKOFF_MS = 30_000;
const BACKOFF_FACTOR = 2;

export type StreamStatus = 'connecting' | 'live' | 'reconnecting';

export interface StreamHandlers {
  /** Sent first on every (re)connect: the newest event id; later events follow it. */
  onHello(lastId: number): void;
  onEvent(event: WebEvent): void;
  onStatus(status: StreamStatus): void;
  onSessionEnded(): void;
  /**
   * Asked after a close that was not 4401. A refused upgrade (no session) reaches the browser only as 1006,
   * so the app probes the API: false means the session is over and the stream stops.
   */
  sessionStillValid(): Promise<boolean>;
}

/** The next reconnect delay: doubles from 1 s up to 30 s. */
export function nextBackoff(currentMs: number): number {
  return Math.min(MAX_BACKOFF_MS, currentMs * BACKOFF_FACTOR);
}

function streamUrl(): string {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}${STREAM_PATH}`;
}

/** The live event stream, reconnecting with backoff until the session ends or `stop` is called. */
export class StreamClient {
  private socket: WebSocket | undefined;
  private backoffMs = INITIAL_BACKOFF_MS;
  private reconnectTimer: number | undefined;
  private stopped = false;

  constructor(private readonly handlers: StreamHandlers) {}

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    window.clearTimeout(this.reconnectTimer);
    this.socket?.close();
    this.socket = undefined;
  }

  private connect(): void {
    if (this.stopped) return;
    this.handlers.onStatus('connecting');
    const socket = new WebSocket(streamUrl());
    this.socket = socket;
    socket.addEventListener('message', (message) => this.handleMessage(message));
    socket.addEventListener('close', (close) => void this.handleClose(close.code));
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

  private async handleClose(code: number): Promise<void> {
    this.socket = undefined;
    if (this.stopped) return;
    if (code === SESSION_ENDED_CLOSE_CODE) return this.endSession();
    this.handlers.onStatus('reconnecting');
    const stillValid = await this.handlers.sessionStillValid();
    if (!stillValid) return this.endSession();
    this.scheduleReconnect();
  }

  private endSession(): void {
    this.stopped = true;
    this.handlers.onSessionEnded();
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = this.backoffMs;
    this.backoffMs = nextBackoff(this.backoffMs);
    this.reconnectTimer = window.setTimeout(() => this.connect(), delay);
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
