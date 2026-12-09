import assert from 'node:assert/strict';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { createHealthServer } from '../health.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { EventStream, MAX_CLIENT_BUFFER_BYTES, MAX_CLIENTS_PER_KEY, MAX_STREAM_CLIENTS, STREAM_BATCH_LIMIT, UNAVAILABLE_CLOSE_CODE } from './stream.js';
import type { StreamClient } from './stream.js';
import { clientAddress } from './client-gate.js';
import { exchangeLoginToken, issueLoginToken } from './sessions.js';

const NOW = new Date('2026-12-03T19:00:00Z');
const SECRET = 'sk-web-stream-secret-value';
/** Long enough that the loop never ticks on its own during a test: tests call pollOnce and pingOnce. */
const IDLE_MS = 3_600_000;
/** The test gate refuses this forwarded address (the real gate is tested in client-gate.test.ts). */
const REFUSED_CLIENT = '172.27.0.2';
const SETTLE_MS = 100;

interface Harness {
  db: DatabaseSync;
  redactor: Redactor;
  stream: EventStream;
  url: string;
  /** The server's public origin (`http://127.0.0.1:<port>`): the Host and Origin a stream must carry. */
  origin: string;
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

function newStream(db: DatabaseSync, redactor: Redactor): EventStream {
  return new EventStream({ db, redactor, now: () => NOW, pollMs: IDLE_MS, pingMs: IDLE_MS });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function withStreamServer(run: (h: Harness) => Promise<void>): Promise<void> {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const stream = newStream(db, redactor);
  const web = { publicOrigin: '', allowClient: (req: IncomingMessage) => clientAddress(req) !== REFUSED_CLIENT, auth: { db, now: () => NOW }, stream };
  const server = createHealthServer({
    startedAt: 0,
    isDbOk: () => true,
    lastPollOkAt: () => undefined,
    lastSchedulerTickAt: () => undefined,
    now: () => NOW.getTime(),
    web,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  web.publicOrigin = `http://127.0.0.1:${port}`;
  try {
    await run({ db, redactor, stream, url: `ws://127.0.0.1:${port}/api/stream`, origin: web.publicOrigin });
  } finally {
    stream.close();
    await closeServer(server);
  }
}

interface Connection {
  socket: WebSocket;
  messages: unknown[];
}

/** Opens a stream as the page would; `forwardedFor` is the X-Forwarded-For Keg's proxy would add, `cookie` a chat session. */
function connect(h: Harness, forwardedFor = '192.0.2.1', cookie?: string): Promise<Connection> {
  const headers: Record<string, string> = { origin: h.origin, 'x-forwarded-for': forwardedFor };
  if (cookie !== undefined) headers['cookie'] = cookie;
  const socket = new WebSocket(h.url, { headers });
  const messages: unknown[] = [];
  socket.on('message', (data) => messages.push(JSON.parse(String(data))));
  return new Promise((resolve, reject) => {
    socket.once('open', () => resolve({ socket, messages }));
    socket.once('error', reject);
  });
}

/** Resolves with the HTTP status of a refused upgrade, and the messages received (must be none). A null header is not sent. */
function refusedStatus(
  url: string,
  headers: { origin: string | null; host?: string; forwardedFor?: string },
): Promise<{ status: number; messages: number }> {
  const sent: Record<string, string> = {};
  if (headers.origin !== null) sent['origin'] = headers.origin;
  if (headers.host !== undefined) sent['host'] = headers.host;
  if (headers.forwardedFor !== undefined) sent['x-forwarded-for'] = headers.forwardedFor;
  const socket = new WebSocket(url, { headers: sent });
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

test('BULLPEN-89: a stream needs the public Host, the exact public Origin and an allowed client, and no login', async () => {
  await withStreamServer(async (h) => {
    appendEvent(h.db, h.redactor, { actor: 'bullpen', kind: 'notice', payload: { n: 1 } });
    const refusals: [string, { origin: string | null; host?: string; forwardedFor?: string }, number][] = [
      ['no Origin', { origin: null }, 403],
      ['a foreign Origin', { origin: 'https://evil.example' }, 403],
      ['the Origin with a path', { origin: `${h.origin}/` }, 403],
      ['a rebound Host with the right Origin', { origin: h.origin, host: 'rebind.attacker.example' }, 403],
      ['a rebound Host and its own Origin', { origin: 'http://rebind.attacker.example', host: 'rebind.attacker.example' }, 403],
      ['a client the gate refuses', { origin: h.origin, forwardedFor: REFUSED_CLIENT }, 403],
    ];
    for (const [label, headers, status] of refusals) {
      assert.deepEqual(await refusedStatus(h.url, headers), { status, messages: 0 }, label);
    }
    const otherPath = h.url.replace('/api/stream', '/api/other');
    assert.deepEqual(await refusedStatus(otherPath, { origin: h.origin }), { status: 404, messages: 0 });
    assert.equal(h.stream.clientCount(), 0);
    assert.equal(h.stream.isRunning(), false);
  });
});

test('a client gets hello, then each new event, redacted', async () => {
  await withStreamServer(async (h) => {
    appendEvent(h.db, h.redactor, { actor: 'bullpen', kind: 'notice', payload: { n: 1 } });
    const client = await connect(h);
    await settle();
    assert.deepEqual([...client.messages], [{ type: 'hello', lastId: 1 }]);
    h.db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'bullpen', 'error', ?)").run(NOW.toISOString(), JSON.stringify({ message: `key ${SECRET}` }));
    h.redactor.register(SECRET);
    h.stream.pollOnce();
    await settle();
    assert.equal(client.messages.length, 2);
    const sent = client.messages[1] as { type: string; event: { id: number; payload: { message: string } } };
    assert.equal(sent.type, 'event');
    assert.equal(sent.event.id, 2);
    assert.equal(sent.event.payload.message, 'key [redacted]');
    client.socket.close();
  });
});

test('BULLPEN-89 (directive #23): chat goes only to a stream opened with a session, and stops when the session ends', async () => {
  await withStreamServer(async (h) => {
    const cookie = `bullpen_session=${exchangeLoginToken(h.db, issueLoginToken(h.db, NOW), NOW) ?? ''}`;
    const open = await connect(h, '192.0.2.1');
    const signedIn = await connect(h, '192.0.2.2', cookie);
    const kinds = (connection: Connection): string[] => connection.messages.slice(1).map((m) => (m as { event: { kind: string } }).event.kind);
    const sendBatch = async (): Promise<void> => {
      appendEvent(h.db, h.redactor, { actor: 'kevin', kind: 'message', payload: { text: 'hi' } });
      appendEvent(h.db, h.redactor, { actor: 'leon', kind: 'ask', payload: { question: 'which?' } });
      appendEvent(h.db, h.redactor, { actor: 'bullpen', kind: 'notice', payload: {} });
      appendEvent(h.db, h.redactor, { actor: 'prototype-replies', kind: 'prototype_reply', payload: { text: 'reply' } });
      h.stream.pollOnce();
      await settle();
    };
    await sendBatch();
    assert.deepEqual(kinds(open), ['notice']);
    assert.deepEqual(kinds(signedIn), ['message', 'ask', 'notice', 'prototype_reply']);
    h.db.prepare('DELETE FROM web_sessions').run();
    await sendBatch();
    assert.deepEqual(kinds(signedIn), ['message', 'ask', 'notice', 'prototype_reply', 'notice'], 'a deleted session no longer sees the chat');
    open.socket.close();
    signedIn.socket.close();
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

test('stream loop stops at shutdown with a client still connected', async () => {
  await withStreamServer(async (h) => {
    const client = await connect(h);
    await settle();
    assert.equal(h.stream.isRunning(), true);
    const closed = new Promise<void>((resolve) => client.socket.once('close', () => resolve()));
    h.stream.close();
    assert.equal(h.stream.isRunning(), false);
    await closed;
    assert.deepEqual(await refusedOrClosed(h), 'closed');
  });
});

/** After shutdown an allowed upgrade is not accepted: the socket is destroyed. */
function refusedOrClosed(h: Harness): Promise<string> {
  const socket = new WebSocket(h.url, { headers: { origin: h.origin } });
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
  db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'bullpen', 'notice', ?)").run(NOW.toISOString(), JSON.stringify({ text: 'one' }));
  db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'bullpen', 'notice', '{broken')").run(NOW.toISOString());
  db.prepare("INSERT INTO events (ts, actor, kind, payload) VALUES (?, 'bullpen', 'notice', ?)").run(NOW.toISOString(), JSON.stringify({ text: 'three' }));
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

test('BULLPEN-89: streams are capped per client (forwarded address) and at 10 in total (503)', async () => {
  await withStreamServer(async (h) => {
    const open: Connection[] = [];
    for (let index = 0; index < MAX_CLIENTS_PER_KEY; index += 1) open.push(await connect(h, '192.0.2.1'));
    const sameClient = await refusedStatus(h.url, { origin: h.origin, forwardedFor: '192.0.2.1' });
    assert.deepEqual(sameClient, { status: 503, messages: 0 });
    const spoofedPrefix = await refusedStatus(h.url, { origin: h.origin, forwardedFor: '198.51.100.7, 192.0.2.1' });
    assert.deepEqual(spoofedPrefix, { status: 503, messages: 0 }, 'only the last X-Forwarded-For entry, the proxy\'s, counts');
    open.push(await connect(h, '192.0.2.2'));
    for (let index = open.length; index < MAX_STREAM_CLIENTS; index += 1) h.stream.addClient(new FakeClient());
    assert.equal(h.stream.clientCount(), MAX_STREAM_CLIENTS);
    assert.deepEqual(await refusedStatus(h.url, { origin: h.origin, forwardedFor: '192.0.2.3' }), { status: 503, messages: 0 });
    for (const connection of open) connection.socket.close();
  });
});

test('an exception in the poll callback is caught and logged once', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const stream = new EventStream({ db, redactor, pollMs: 5, pingMs: IDLE_MS });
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
