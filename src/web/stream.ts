import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { latestEventId, listEvents } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { serializeForClient } from './client-json.js';
import { logWebError } from './log-error.js';

export const STREAM_POLL_MS = 1_000;
export const STREAM_PING_MS = 30_000;
/** A client whose unsent data exceeds this is too slow to keep: it is dropped, never waited on. */
export const MAX_CLIENT_BUFFER_BYTES = 1_048_576;
/** Events read per poll: a burst drains over several ticks instead of blocking one. */
export const STREAM_BATCH_LIMIT = 500;
/** The stream is send-only; clients have nothing to say beyond pong frames. */
const MAX_INBOUND_PAYLOAD_BYTES = 1_024;
const ERROR_STAGE = 'web_stream';
/** Close code for a stream whose session expired or was deleted (4000-4999 are application codes). */
export const SESSION_ENDED_CLOSE_CODE = 4401;
const SESSION_ENDED_REASON = 'session ended';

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
  pollMs?: number;
  pingMs?: number;
}

/** Re-checks the client's session (the one it upgraded with); an expired or deleted session ends the stream. */
export type SessionCheck = () => boolean;

const NO_SESSION_CHECK: SessionCheck = () => true;

interface ClientState {
  /** Cleared at each ping; a client that has not answered by the next ping is dropped. */
  alive: boolean;
  isAuthorised: SessionCheck;
}

/**
 * The live event stream at /api/stream. One server-side poll loop reads new event rows every second and
 * sends each to every client as `{type:'event', event}`. The loop starts with the first client and stops when
 * the last one leaves or at shutdown. Authorisation happens before `acceptUpgrade` (see upgrade.ts).
 */
export class EventStream {
  private readonly clients = new Map<StreamClient, ClientState>();
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: MAX_INBOUND_PAYLOAD_BYTES });
  private readonly pollMs: number;
  private readonly pingMs: number;
  private lastId = 0;
  private pollTimer: NodeJS.Timeout | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  private closed = false;
  private failing = false;

  constructor(private readonly deps: EventStreamDeps) {
    this.pollMs = deps.pollMs ?? STREAM_POLL_MS;
    this.pingMs = deps.pingMs ?? STREAM_PING_MS;
  }

  /**
   * Completes a WebSocket upgrade the caller has already authorised; `isAuthorised` is re-checked at every
   * ping. After `close`, the socket is destroyed.
   */
  acceptUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, isAuthorised: SessionCheck): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    this.server.handleUpgrade(req, socket, head, (ws) => this.attachSocket(ws, isAuthorised));
  }

  /** Registers a client and sends it `{type:'hello', lastId}`: every later event reaches it through the loop. */
  addClient(client: StreamClient, isAuthorised: SessionCheck = NO_SESSION_CHECK): void {
    if (this.closed) {
      client.terminate();
      return;
    }
    this.startLoop();
    this.clients.set(client, { alive: true, isAuthorised });
    this.sendTo(client, serializeForClient(this.deps.redactor, { type: 'hello', lastId: this.lastId }));
  }

  removeClient(client: StreamClient): void {
    this.clients.delete(client);
    if (this.clients.size === 0) this.stopLoop();
  }

  /** One poll: sends the next batch of new events to every client whose session still holds. Public for tests. */
  pollOnce(): void {
    const events = this.readNewEvents();
    if (events.length > 0) this.closeEndedSessions();
    for (const event of events) {
      this.lastId = event.id;
      this.broadcast(serializeForClient(this.deps.redactor, { type: 'event', event }));
    }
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

  private attachSocket(ws: WebSocket, isAuthorised: SessionCheck): void {
    ws.on('pong', () => this.markAlive(ws));
    ws.on('close', () => this.removeClient(ws));
    ws.on('error', () => this.drop(ws));
    this.addClient(ws, isAuthorised);
  }

  /** Closes (code 4401) every client whose session expired or was deleted; it gets nothing more. */
  private closeEndedSessions(): void {
    for (const [client, state] of [...this.clients]) {
      if (this.sessionStillValid(state)) continue;
      this.removeClient(client);
      client.close(SESSION_ENDED_CLOSE_CODE, SESSION_ENDED_REASON);
    }
  }

  /** A check that throws (the database is closing) counts as no session. */
  private sessionStillValid(state: ClientState): boolean {
    try {
      return state.isAuthorised();
    } catch (error) {
      this.reportFailure(error);
      return false;
    }
  }

  private markAlive(client: StreamClient): void {
    const state = this.clients.get(client);
    if (state !== undefined) state.alive = true;
  }

  private startLoop(): void {
    if (this.pollTimer !== undefined) return;
    this.lastId = this.readLatestId();
    this.pollTimer = setInterval(() => this.pollOnce(), this.pollMs);
    this.pingTimer = setInterval(() => this.pingOnce(), this.pingMs);
    this.pollTimer.unref();
    this.pingTimer.unref();
  }

  private stopLoop(): void {
    clearInterval(this.pollTimer);
    clearInterval(this.pingTimer);
    this.pollTimer = undefined;
    this.pingTimer = undefined;
  }

  private readLatestId(): number {
    try {
      return latestEventId(this.deps.db);
    } catch (error) {
      this.reportFailure(error);
      return this.lastId;
    }
  }

  private readNewEvents(): ReturnType<typeof listEvents> {
    try {
      const events = listEvents(this.deps.db, this.lastId, STREAM_BATCH_LIMIT);
      this.failing = false;
      return events;
    } catch (error) {
      this.reportFailure(error);
      return [];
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
