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
export const MAX_CLIENT_BUFFER_BYTES = 1_048_576;
export const STREAM_BATCH_LIMIT = 500;
export const MAX_STREAM_CLIENTS = 10;
export const MAX_CLIENTS_PER_KEY = 5;
export const UNAVAILABLE_CLOSE_CODE = 1011;
export const TRY_AGAIN_LATER_CLOSE_CODE = 1013;
const UNAVAILABLE_REASON = 'stream unavailable';
const TRY_AGAIN_LATER_REASON = 'too many streams';
const MAX_INBOUND_PAYLOAD_BYTES = 1_024;
const ERROR_STAGE = 'web_stream';
const BAD_EVENT_STAGE = 'web_stream bad_event';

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
  alive: boolean;
  key: string | undefined;
  session: SessionRecord | undefined;
}

export class EventStream {
  private readonly clients = new Map<StreamClient, ClientState>();
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: MAX_INBOUND_PAYLOAD_BYTES });
  private readonly pollMs: number;
  private readonly pingMs: number;
  private readonly now: () => Date;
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

  hasRoom(key: string | undefined): boolean {
    if (this.clients.size >= MAX_STREAM_CLIENTS) return false;
    if (key === undefined) return true;
    return this.countForKey(key) < MAX_CLIENTS_PER_KEY;
  }

  acceptUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, key: string, session: SessionRecord | undefined): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    this.server.handleUpgrade(req, socket, head, (ws) => this.attachSocket(ws, key, session));
  }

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
    this.lastId = undefined;
  }

  private runSafely(work: () => void): void {
    try {
      work();
      this.failing = false;
    } catch (error) {
      this.reportFailure(error);
    }
  }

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

  private logBadRows(badIds: number[]): void {
    for (const id of badIds) {
      logWebError(this.deps.db, this.deps.redactor, BAD_EVENT_STAGE, new Error(`event ${id} skipped: its payload does not parse`));
    }
  }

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
