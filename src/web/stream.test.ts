import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { createHealthServer } from '../health.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { exchangeLoginToken, issueLoginToken } from './sessions.js';
import { EventStream, MAX_CLIENT_BUFFER_BYTES, MAX_STREAM_CLIENTS, SESSION_ENDED_CLOSE_CODE, STREAM_BATCH_LIMIT, UNAVAILABLE_CLOSE_CODE } from './stream.js';
import type { StreamClient } from './stream.js';

const NOW = new Date('2026-12-03T19:00:00Z');
const SECRET = 'sk-web-stream-secret-value';
/** Long enough that the loop never ticks on its own during a test: tests call pollOnce and pingOnce. */
const IDLE_MS = 3_600_000;
const SETTLE_MS = 100;
const ORIGIN = 'https://bullpen.example.test';
const SESSION_HOURS_MS = 12 * 60 * 60 * 1000;

interface Harness {
  db: DatabaseSync;
  redactor: Redactor;
  stream: EventStream;
  url: string;
  cookie: string;
  setNow(at: Date): void;
}

class FakeClient implements StreamClient {
  bufferedAmount = 0;
  readonly sent: string[] = [];
  pings = 0;
  terminated = false;

  send(data: string): void {
    this.sent.push(data);
  }

  ping(): void {
    this.pings += 1;
  }

  closedWith: number | undefined;

  close(code: number): void {
    this.closedWith = code;
  }

  terminate(): void {
    this.terminated = true;
  }
}

function newStream(db: DatabaseSync, redactor: Redactor, now: () => Date = () => NOW): EventStream {
  return new EventStream({ db, redactor, now, pollMs: IDLE_MS, pingMs: IDLE_MS });
}

function sessionCookie(db: DatabaseSync): string {
  const sessionId = exchangeLoginToken(db, issueLoginToken(db, NOW), NOW);
  if (sessionId === undefined) throw new Error('no session');
  return `bullpen_session=${sessionId}`;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function withStreamServer(run: (h: Harness) => Promise<void>): Promise<void> {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  let clock = NOW;
  const stream = newStream(db, redactor, () => clock);
  const server = createHealthServer({
    startedAt: 0,
    isDbOk: () => true,
    lastPollOkAt: () => undefined,
    lastSchedulerTickAt: () => undefined,
    now: () => clock.getTime(),
    web: { db, now: () => clock, stream: { events: stream, allowedOrigin: ORIGIN } },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const setNow = (at: Date): void => { clock = at; };
    await run({ db, redactor, stream, url: `ws://127.0.0.1:${port}/api/stream`, cookie: sessionCookie(db), setNow });
  } finally {
    stream.close();
    await closeServer(server);
  }
}

interface Connection {
  socket: WebSocket;
  messages: unknown[];
}

function connect(url: string, cookie: string): Promise<Connection> {
  const socket = new WebSocket(url, { headers: { cookie, origin: ORIGIN } });
  const messages: unknown[] = [];
  socket.on('message', (data) => messages.push(JSON.parse(String(data))));
  return new Promise((resolve, reject) => {
    socket.once('open', () => resolve({ socket, messages }));
    socket.once('error', reject);
  });
}

/** Resolves with the HTTP status of a refused upgrade, and the messages received (must be none). `origin` null: no Origin header. */
function refusedStatus(url: string, cookie: string | undefined, origin: string | null = ORIGIN): Promise<{ status: number; messages: number }> {
  const headers: Record<string, string> = {};
  if (cookie !== undefined) headers['cookie'] = cookie;
  if (origin !== null) headers['origin'] = origin;
  const socket = new WebSocket(url, { headers });
  let messages = 0;
  socket.on('message', () => { messages += 1; });
  socket.on('error', () => undefined);
  return new Promise((resolve, reject) => {
    socket.once('open', () => reject(new Error('upgrade was accepted')));
    socket.once('unexpected-response', (_req, res) => {
      resolve({ status: res.statusCode ?? 0, messages });
      res.resume();
    });
  });
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
}

test('ws upgrade requires session', async () => {
  await withStreamServer(async (h) => {
    appendEvent(h.db, h.redactor, { actor: 'bullpen', kind: 'notice', payload: { n: 1 } });
    assert.deepEqual(await refusedStatus(h.url, undefined), { status: 401, messages: 0 });
    assert.deepEqual(await refusedStatus(h.url, `bullpen_session=${'b'.repeat(64)}`), { status: 401, messages: 0 });
    const otherPath = h.url.replace('/api/stream', '/api/other');
    assert.deepEqual(await refusedStatus(otherPath, undefined), { status: 401, messages: 0 });
    assert.deepEqual(await refusedStatus(otherPath, h.cookie), { status: 404, messages: 0 });
    assert.equal(h.stream.clientCount(), 0);
    assert.equal(h.stream.isRunning(), false);
  });
});

test('ws upgrade requires the exact public origin, checked before the session', async () => {
  await withStreamServer(async (h) => {
    assert.deepEqual(await refusedStatus(h.url, h.cookie, null), { status: 403, messages: 0 });
    assert.deepEqual(await refusedStatus(h.url, h.cookie, 'https://evil.example'), { status: 403, messages: 0 });
    assert.deepEqual(await refusedStatus(h.url, h.cookie, `${ORIGIN}/`), { status: 403, messages: 0 });
    assert.deepEqual(await refusedStatus(h.url, undefined, 'https://evil.example'), { status: 403, messages: 0 });
    assert.equal(h.stream.clientCount(), 0);
  });
});

test('a signed-in client gets hello, then each new event, redacted', async () => {
  await withStreamServer(async (h) => {
    appendEvent(h.db, h.redactor, { actor: 'bullpen', kind: 'notice', payload: { n: 1 } });
    const client = await connect(h.url, h.cookie);
    await settle();
    assert.deepEqual([...client.messages], [{ type: 'hello', lastId: 1 }]);
    h.db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'leon', 'message', ?)").run(NOW.toISOString(), JSON.stringify({ text: `key ${SECRET}` }));
    h.redactor.register(SECRET);
    h.stream.pollOnce();
    await settle();
    assert.equal(client.messages.length, 2);
    const sent = client.messages[1] as { type: string; event: { id: number; payload: { text: string } } };
    assert.equal(sent.type, 'event');
    assert.equal(sent.event.id, 2);
    assert.equal(sent.event.payload.text, 'key [redacted]');
    client.socket.close();
  });
});

test('slow client is dropped', () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const stream = newStream(db, redactor);
  const slow = new FakeClient();
  const fast = new FakeClient();
  stream.addClient(slow);
  stream.addClient(fast);
  slow.bufferedAmount = MAX_CLIENT_BUFFER_BYTES + 1;
  appendEvent(db, redactor, { actor: 'bullpen', kind: 'notice', payload: { n: 1 } });
  stream.pollOnce();
  assert.equal(slow.terminated, true);
  assert.equal(slow.sent.length, 1, 'only the hello reached the slow client');
  assert.equal(fast.terminated, false);
  assert.equal(fast.sent.length, 2);
  assert.equal(stream.clientCount(), 1);
  stream.close();
});

test('a burst of 1000 events drains in bounded batches', () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const stream = newStream(db, redactor);
  const client = new FakeClient();
  stream.addClient(client);
  for (let index = 0; index < 1000; index += 1) appendEvent(db, redactor, { actor: 'bullpen', kind: 'notice', payload: { index } });
  stream.pollOnce();
  assert.equal(client.sent.length, 1 + STREAM_BATCH_LIMIT);
  stream.pollOnce();
  assert.equal(client.sent.length, 1 + 1000);
  stream.pollOnce();
  assert.equal(client.sent.length, 1 + 1000);
  stream.close();
});

test('a client that misses a ping is dropped', () => {
  const db = openDatabase(':memory:');
  const stream = newStream(db, new Redactor());
  const client = new FakeClient();
  stream.addClient(client);
  stream.pingOnce();
  assert.equal(client.pings, 1);
  stream.pingOnce();
  assert.equal(client.terminated, true);
  assert.equal(stream.isRunning(), false);
  stream.close();
});

test('the poll loop starts with the first client and stops with the last', () => {
  const db = openDatabase(':memory:');
  const stream = newStream(db, new Redactor());
  assert.equal(stream.isRunning(), false);
  const first = new FakeClient();
  const second = new FakeClient();
  stream.addClient(first);
  stream.addClient(second);
  assert.equal(stream.isRunning(), true);
  stream.removeClient(first);
  assert.equal(stream.isRunning(), true);
  stream.removeClient(second);
  assert.equal(stream.isRunning(), false);
  stream.close();
});

function closeCode(socket: WebSocket): Promise<number> {
  return new Promise((resolve) => socket.once('close', (code) => resolve(code)));
}

test('a session expiring mid-stream closes the socket with 4401 and sends no further events', async () => {
  await withStreamServer(async (h) => {
    const client = await connect(h.url, h.cookie);
    await settle();
    appendEvent(h.db, h.redactor, { actor: 'bullpen', kind: 'notice', payload: { n: 1 } });
    h.stream.pollOnce();
    await settle();
    assert.equal(client.messages.length, 2, 'hello and one event while the session holds');
    const closed = closeCode(client.socket);
    h.setNow(new Date(NOW.getTime() + SESSION_HOURS_MS));
    appendEvent(h.db, h.redactor, { actor: 'bullpen', kind: 'notice', payload: { n: 2 } });
    h.stream.pollOnce();
    assert.equal(await closed, SESSION_ENDED_CLOSE_CODE);
    assert.equal(client.messages.length, 2, 'no event after the session ended');
    assert.equal(h.stream.clientCount(), 0);
  });
});

test('a stream whose session is deleted is closed with 4401 at the next ping', async () => {
  await withStreamServer(async (h) => {
    const client = await connect(h.url, h.cookie);
    await settle();
    h.stream.pingOnce();
    assert.equal(h.stream.clientCount(), 1, 'a valid session stays connected');
    const closed = closeCode(client.socket);
    h.db.prepare('DELETE FROM web_sessions').run();
    h.stream.pingOnce();
    assert.equal(await closed, SESSION_ENDED_CLOSE_CODE);
    assert.equal(h.stream.clientCount(), 0);
    assert.equal(h.stream.isRunning(), false);
  });
});

test('stream loop stops at shutdown with a client still connected', async () => {
  await withStreamServer(async (h) => {
    const client = await connect(h.url, h.cookie);
    await settle();
    assert.equal(h.stream.isRunning(), true);
    const closed = new Promise<void>((resolve) => client.socket.once('close', () => resolve()));
    h.stream.close();
    assert.equal(h.stream.isRunning(), false);
    await closed;
    assert.deepEqual(await refusedOrClosed(h.url, h.cookie), 'closed');
  });
});

/** After shutdown an authorised upgrade is not accepted: the socket is destroyed. */
function refusedOrClosed(url: string, cookie: string): Promise<string> {
  const socket = new WebSocket(url, { headers: { cookie, origin: ORIGIN } });
  return new Promise((resolve) => {
    socket.once('open', () => resolve('open'));
    socket.once('error', () => resolve('closed'));
  });
}

test('a corrupt event row is skipped and logged with its id; the stream keeps going', () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const stream = newStream(db, redactor);
  const client = new FakeClient();
  stream.addClient(client);
  db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'leon', 'message', ?)").run(NOW.toISOString(), JSON.stringify({ text: 'one' }));
  db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'leon', 'message', '{broken')").run(NOW.toISOString());
  db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'leon', 'message', ?)").run(NOW.toISOString(), JSON.stringify({ text: 'three' }));
  stream.pollOnce();
  const ids = client.sent.slice(1).map((data) => (JSON.parse(data) as { event: { id: number } }).event.id);
  assert.deepEqual(ids, [1, 3]);
  const logged = db.prepare("SELECT payload FROM events WHERE kind = 'error'").all().map((row) => String(row['payload']));
  assert.equal(logged.length, 1);
  assert.match(logged[0] ?? '', /event 2 skipped/);
  stream.pollOnce();
  assert.equal(client.sent.length, 4, 'the error event itself follows; row 2 is not retried');
  stream.close();
});

test('stream connections are capped at 3 per session and 10 in total (503)', async () => {
  await withStreamServer(async (h) => {
    const open = [await connect(h.url, h.cookie), await connect(h.url, h.cookie), await connect(h.url, h.cookie)];
    assert.deepEqual(await refusedStatus(h.url, h.cookie), { status: 503, messages: 0 });
    for (let index = open.length; index < MAX_STREAM_CLIENTS; index += 1) h.stream.addClient(new FakeClient());
    assert.equal(h.stream.clientCount(), MAX_STREAM_CLIENTS);
    assert.deepEqual(await refusedStatus(h.url, sessionCookie(h.db)), { status: 503, messages: 0 });
    for (const connection of open) connection.socket.close();
  });
});

test('an exception in the poll callback is caught and logged once', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const stream = new EventStream({ db, redactor, now: () => NOW, pollMs: 5, pingMs: IDLE_MS });
  let reads = 0;
  const throwing: StreamClient = {
    get bufferedAmount(): number {
      reads += 1;
      if (reads > 1) throw new Error('socket state unreadable');
      return 0;
    },
    send: () => undefined,
    ping: () => undefined,
    close: () => undefined,
    terminate: () => undefined,
  };
  stream.addClient(throwing);
  appendEvent(db, redactor, { actor: 'bullpen', kind: 'notice', payload: { n: 1 } });
  await settle();
  assert.equal(stream.isRunning(), true, 'the loop survives');
  const logged = db.prepare("SELECT payload FROM events WHERE kind = 'error'").all().map((row) => String(row['payload']));
  assert.equal(logged.length, 1);
  assert.match(logged[0] ?? '', /socket state unreadable/);
  stream.close();
});

test('when the event log cannot be read at start, no hello is sent and the client is closed with 1011', () => {
  const db = openDatabase(':memory:');
  const stream = newStream(db, new Redactor());
  db.exec('ALTER TABLE events RENAME TO events_away');
  const refused = new FakeClient();
  stream.addClient(refused);
  assert.equal(refused.closedWith, UNAVAILABLE_CLOSE_CODE);
  assert.deepEqual(refused.sent, []);
  assert.equal(stream.isRunning(), false);
  db.exec('ALTER TABLE events_away RENAME TO events');
  const later = new FakeClient();
  stream.addClient(later);
  assert.deepEqual(later.sent.map((data) => JSON.parse(data) as unknown), [{ type: 'hello', lastId: 0 }]);
  stream.close();
});
