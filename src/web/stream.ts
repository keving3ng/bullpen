import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { latestEventId, readEventsAfter } from '../store/events.js';
import type { EventPage, StoredEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { serializeForClient } from './client-json.js';
import { publicEvent } from './chat-privacy.js';
import { logWebError } from './log-error.js';
import { sessionRecordValid } from './sessions.js';
import type { SessionRecord } from './sessions.js';

export const STREAM_POLL_MS = 1_000;
export const STREAM_PING_MS = 30_000;
/** A client whose unsent data exceeds this is too slow to keep: it is dropped, never waited on. */
export const MAX_CLIENT_BUFFER_BYTES = 1_048_576;
/** Events read per poll: a burst drains over several ticks instead of blocking one. */
export const STREAM_BATCH_LIMIT = 500;
/** Open streams in total, and per client (see clientKey in upgrade.ts: a phone and a Mac with a few tabs). */
export const MAX_STREAM_CLIENTS = 10;
export const MAX_CLIENTS_PER_KEY = 5;
/** Close code when the stream cannot read the event log to start (RFC 6455 1011: internal error). */
export const UNAVAILABLE_CLOSE_CODE = 1011;
/** Close code when the caps were reached between the upgrade check and the handshake (1013: try again later). */
export const TRY_AGAIN_LATER_CLOSE_CODE = 1013;
const UNAVAILABLE_REASON = 'stream unavailable';
const TRY_AGAIN_LATER_REASON = 'too many streams';
/** The stream is send-only; clients have nothing to say beyond pong frames. */
const MAX_INBOUND_PAYLOAD_BYTES = 1_024;
const ERROR_STAGE = 'web_stream';
const BAD_EVENT_STAGE = 'web_stream bad_event';

/** The part of a WebSocket the stream uses (a fake in tests). */
export interface StreamClient {
  readonly bufferedAmount: number;
  send(data: string): void;
  ping(): void;
  close(code: number, reason: string): void;
  terminate(): void;
}

export interface EventStreamDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now?: () => Date;
  pollMs?: number;
  pingMs?: number;
}

interface ClientState {
  /** Cleared at each ping; a client that has not answered by the next ping is dropped. */
  alive: boolean;
  /** Who opened it (clientKey in upgrade.ts), for the per-client cap; undefined only for test fakes. */
  key: string | undefined;
  /** The chat session it opened with (hash and expiry, never the raw id); undefined: no chat is sent to it. */
  session: SessionRecord | undefined;
}

/**
 * The live event stream at /api/stream. One server-side poll loop reads new event rows every second and
 * sends each to every client as `{type:'event', event}`. The loop starts with the first client and stops when
 * the last one leaves or at shutdown. Host and Origin are checked before `acceptUpgrade` (see upgrade.ts).
 * Only clients that opened with a session get events whole; the rest get the public view (chat-privacy.ts). The
 * session is re-checked before each batch: once it has expired or been deleted the client gets the public view.
 */
export class EventStream {
  private readonly clients = new Map<StreamClient, ClientState>();
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: MAX_INBOUND_PAYLOAD_BYTES });
  private readonly pollMs: number;
  private readonly pingMs: number;
  private readonly now: () => Date;
  /** The id of the last event row read; undefined until the event log could be read for this run of the loop. */
  private lastId: number | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  private closed = false;
  private failing = false;

  constructor(private readonly deps: EventStreamDeps) {
    this.pollMs = deps.pollMs ?? STREAM_POLL_MS;
    this.pingMs = deps.pingMs ?? STREAM_PING_MS;
    this.now = deps.now ?? ((): Date => new Date());
  }

  /** True when one more client (with this key, if given) stays within the total and per-client caps. */
  hasRoom(key: string | undefined): boolean {
    if (this.clients.size >= MAX_STREAM_CLIENTS) return false;
    if (key === undefined) return true;
    return this.countForKey(key) < MAX_CLIENTS_PER_KEY;
  }

  /** Completes a WebSocket upgrade the caller has already authorised. After `close`, the socket is destroyed. */
  acceptUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, key: string, session: SessionRecord | undefined): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    this.server.handleUpgrade(req, socket, head, (ws) => this.attachSocket(ws, key, session));
  }

  /** Registers a client and sends it `{type:'hello', lastId}`: every later event reaches it through the loop. */
  addClient(client: StreamClient, key?: string, session?: SessionRecord): void {
    if (this.closed) {
      client.terminate();
      return;
    }
    if (!this.hasRoom(key)) {
      client.close(TRY_AGAIN_LATER_CLOSE_CODE, TRY_AGAIN_LATER_REASON);
      return;
    }
    const lastId = this.ensureCursor();
    if (lastId === undefined) {
      client.close(UNAVAILABLE_CLOSE_CODE, UNAVAILABLE_REASON);
      return;
    }
    this.clients.set(client, { alive: true, key, session });
    this.startLoop();
    this.sendTo(client, serializeForClient(this.deps.redactor, { type: 'hello', lastId }));
  }

  removeClient(client: StreamClient): void {
    this.clients.delete(client);
    if (this.clients.size === 0) this.stopLoop();
  }

  /** One poll: sends the next batch of new events to every client (chat only to clients with a live session). Public for tests. */
  pollOnce(): void {
    const afterId = this.ensureCursor();
    if (afterId === undefined) return;
    const page = this.readPage(afterId);
    if (page === undefined) return;
    this.logBadRows(page.badIds);
    if (page.events.length > 0) this.forgetEndedSessions();
    for (const event of page.events) this.broadcast(event);
    this.lastId = page.lastScannedId ?? afterId;
  }

  /** One keepalive round: drops clients that missed the last ping and pings the rest. Public for tests. */
  pingOnce(): void {
    for (const [client, state] of [...this.clients]) {
      if (!state.alive) {
        this.drop(client);
        continue;
      }
      state.alive = false;
      client.ping();
    }
  }

  isRunning(): boolean {
    return this.pollTimer !== undefined;
  }

  clientCount(): number {
    return this.clients.size;
  }

  /** Shutdown: stops the loop, drops every client and refuses new ones. */
  close(): void {
    this.closed = true;
    this.stopLoop();
    for (const client of [...this.clients.keys()]) client.terminate();
    this.clients.clear();
    this.server.close();
  }

  private attachSocket(ws: WebSocket, key: string, session: SessionRecord | undefined): void {
    ws.on('pong', () => this.markAlive(ws));
    ws.on('close', () => this.removeClient(ws));
    ws.on('error', () => this.drop(ws));
    this.addClient(ws, key, session);
  }

  /** A session that expired or whose row was deleted no longer sees the chat. */
  private forgetEndedSessions(): void {
    const now = this.now();
    for (const state of this.clients.values()) {
      if (state.session !== undefined && !sessionRecordValid(this.deps.db, state.session, now)) state.session = undefined;
    }
  }

  private countForKey(key: string): number {
    let count = 0;
    for (const state of this.clients.values()) {
      if (state.key === key) count += 1;
    }
    return count;
  }

  private markAlive(client: StreamClient): void {
    const state = this.clients.get(client);
    if (state !== undefined) state.alive = true;
  }

  private startLoop(): void {
    if (this.pollTimer !== undefined) return;
    this.pollTimer = setInterval(() => this.runSafely(() => this.pollOnce()), this.pollMs);
    this.pingTimer = setInterval(() => this.runSafely(() => this.pingOnce()), this.pingMs);
    this.pollTimer.unref();
    this.pingTimer.unref();
  }

  private stopLoop(): void {
    clearInterval(this.pollTimer);
    clearInterval(this.pingTimer);
    this.pollTimer = undefined;
    this.pingTimer = undefined;
    // The next start re-reads the newest id, so its hello is current.
    this.lastId = undefined;
  }

  /** Nothing a timer callback does may throw out of setInterval (that would end the process). */
  private runSafely(work: () => void): void {
    try {
      work();
      this.failing = false;
    } catch (error) {
      this.reportFailure(error);
    }
  }

  /** The id to read after; reads the newest id when the loop has none yet. Undefined while the log is unreadable. */
  private ensureCursor(): number | undefined {
    if (this.lastId !== undefined) return this.lastId;
    try {
      this.lastId = latestEventId(this.deps.db);
      return this.lastId;
    } catch (error) {
      this.reportFailure(error);
      return undefined;
    }
  }

  private readPage(afterId: number): EventPage | undefined {
    try {
      return readEventsAfter(this.deps.db, afterId, STREAM_BATCH_LIMIT);
    } catch (error) {
      this.reportFailure(error);
      return undefined;
    }
  }

  /** A corrupt row is skipped (the cursor moves past it) and logged once, with its id. */
  private logBadRows(badIds: number[]): void {
    for (const id of badIds) {
      logWebError(this.deps.db, this.deps.redactor, BAD_EVENT_STAGE, new Error(`event ${id} skipped: its payload does not parse`));
    }
  }

  /** Logged once per run of failures, not every second. */
  private reportFailure(error: unknown): void {
    if (this.failing) return;
    this.failing = true;
    logWebError(this.deps.db, this.deps.redactor, ERROR_STAGE, error);
  }

  private broadcast(event: StoredEvent): void {
    const whole = serializeForClient(this.deps.redactor, { type: 'event', event });
    const shown = publicEvent(event);
    const open = shown === undefined ? undefined : serializeForClient(this.deps.redactor, { type: 'event', event: shown });
    for (const [client, state] of [...this.clients]) {
      const data = state.session === undefined ? open : whole;
      if (data !== undefined) this.sendTo(client, data);
    }
  }

  private sendTo(client: StreamClient, data: string): void {
    if (client.bufferedAmount > MAX_CLIENT_BUFFER_BYTES) {
      this.drop(client);
      return;
    }
    client.send(data);
  }

  private drop(client: StreamClient): void {
    client.terminate();
    this.removeClient(client);
  }
}
