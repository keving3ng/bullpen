import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { latestEventId, readEventsAfter } from '../store/events.js';
import type { EventPage } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { serializeForClient } from './client-json.js';
import { logWebError } from './log-error.js';
import { sessionRecordValid } from './sessions.js';
import type { SessionRecord } from './sessions.js';

export const STREAM_POLL_MS = 1_000;
export const STREAM_PING_MS = 30_000;
/** A client whose unsent data exceeds this is too slow to keep: it is dropped, never waited on. */
export const MAX_CLIENT_BUFFER_BYTES = 1_048_576;
/** Events read per poll: a burst drains over several ticks instead of blocking one. */
export const STREAM_BATCH_LIMIT = 500;
/** Open streams in total, and per session (one browser with a few tabs). */
export const MAX_STREAM_CLIENTS = 10;
export const MAX_CLIENTS_PER_SESSION = 3;
/** Close code for a stream whose session expired or was deleted (4000-4999 are application codes). */
export const SESSION_ENDED_CLOSE_CODE = 4401;
/** Close code when the stream cannot read the event log to start (RFC 6455 1011: internal error). */
export const UNAVAILABLE_CLOSE_CODE = 1011;
/** Close code when the caps were reached between the upgrade check and the handshake (1013: try again later). */
export const TRY_AGAIN_LATER_CLOSE_CODE = 1013;
const SESSION_ENDED_REASON = 'session ended';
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
  /** The session the client upgraded with (hash and expiry, never the raw id); undefined only for test fakes. */
  session: SessionRecord | undefined;
}

/**
 * The live event stream at /api/stream. One server-side poll loop reads new event rows every second and
 * sends each to every client as `{type:'event', event}`. The loop starts with the first client and stops when
 * the last one leaves or at shutdown. Origin and session are checked before `acceptUpgrade` (see upgrade.ts);
 * the session is re-checked before every batch and every ping.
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

  /** True when one more client (of this session, if given) stays within the total and per-session caps. */
  hasRoom(idHash: string | undefined): boolean {
    if (this.clients.size >= MAX_STREAM_CLIENTS) return false;
    if (idHash === undefined) return true;
    return this.countForSession(idHash) < MAX_CLIENTS_PER_SESSION;
  }

  /** Completes a WebSocket upgrade the caller has already authorised. After `close`, the socket is destroyed. */
  acceptUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, session: SessionRecord): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    this.server.handleUpgrade(req, socket, head, (ws) => this.attachSocket(ws, session));
  }

  /** Registers a client and sends it `{type:'hello', lastId}`: every later event reaches it through the loop. */
  addClient(client: StreamClient, session?: SessionRecord): void {
    if (this.closed) {
      client.terminate();
      return;
    }
    if (!this.hasRoom(session?.idHash)) {
      client.close(TRY_AGAIN_LATER_CLOSE_CODE, TRY_AGAIN_LATER_REASON);
      return;
    }
    const lastId = this.ensureCursor();
    if (lastId === undefined) {
      client.close(UNAVAILABLE_CLOSE_CODE, UNAVAILABLE_REASON);
      return;
    }
    this.clients.set(client, { alive: true, session });
    this.startLoop();
    this.sendTo(client, serializeForClient(this.deps.redactor, { type: 'hello', lastId }));
  }

  removeClient(client: StreamClient): void {
    this.clients.delete(client);
    if (this.clients.size === 0) this.stopLoop();
  }

  /** One poll: sends the next batch of new events to every client whose session still holds. Public for tests. */
  pollOnce(): void {
    const afterId = this.ensureCursor();
    if (afterId === undefined) return;
    const page = this.readPage(afterId);
    if (page === undefined) return;
    this.logBadRows(page.badIds);
    if (page.events.length > 0) this.closeEndedSessions();
    for (const event of page.events) {
      this.broadcast(serializeForClient(this.deps.redactor, { type: 'event', event }));
    }
    this.lastId = page.lastScannedId ?? afterId;
  }

  /** One keepalive round: closes clients whose session ended, drops those that missed the last ping, pings the rest. Public for tests. */
  pingOnce(): void {
    this.closeEndedSessions();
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

  private attachSocket(ws: WebSocket, session: SessionRecord): void {
    ws.on('pong', () => this.markAlive(ws));
    ws.on('close', () => this.removeClient(ws));
    ws.on('error', () => this.drop(ws));
    this.addClient(ws, session);
  }

  private countForSession(idHash: string): number {
    let count = 0;
    for (const state of this.clients.values()) {
      if (state.session?.idHash === idHash) count += 1;
    }
    return count;
  }

  private markAlive(client: StreamClient): void {
    const state = this.clients.get(client);
    if (state !== undefined) state.alive = true;
  }

  /** Closes (code 4401) every client whose session expired or was deleted; each session is checked once. */
  private closeEndedSessions(): void {
    const verdicts = new Map<string, boolean>();
    for (const [client, state] of [...this.clients]) {
      if (state.session === undefined) continue;
      const valid = verdicts.get(state.session.idHash) ?? this.sessionStillValid(state.session);
      verdicts.set(state.session.idHash, valid);
      if (valid) continue;
      this.removeClient(client);
      client.close(SESSION_ENDED_CLOSE_CODE, SESSION_ENDED_REASON);
    }
  }

  /** A check that throws (the database is closing) counts as no session. */
  private sessionStillValid(session: SessionRecord): boolean {
    try {
      return sessionRecordValid(this.deps.db, session, this.now());
    } catch (error) {
      this.reportFailure(error);
      return false;
    }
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

  private broadcast(data: string): void {
    for (const client of [...this.clients.keys()]) this.sendTo(client, data);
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
