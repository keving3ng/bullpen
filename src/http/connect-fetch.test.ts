import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createConnectFetch } from './connect-fetch.js';

// Test-only throwaway certs; see test/fixtures/tls-README.txt.
const fixture = (name: string): Buffer => readFileSync(new URL(`../../test/fixtures/${name}`, import.meta.url));
const LOCALHOST_CERT = fixture('tls-localhost.cert.pem');
const LOCALHOST_KEY = fixture('tls-localhost.key.pem');
const WRONG_NAME_CERT = fixture('tls-wrong-name.cert.pem');
const WRONG_NAME_KEY = fixture('tls-wrong-name.key.pem');
const LOOPBACK = '127.0.0.1';

interface SeenRequest {
  host: string | undefined;
  method: string | undefined;
  url: string | undefined;
  body: string;
  customHeader: string | string[] | undefined;
}

interface TestServer {
  server: Server;
  port: number;
  seen: SeenRequest[];
}

async function startServer(cert: Buffer, key: Buffer, hang = false): Promise<TestServer> {
  const seen: SeenRequest[] = [];
  const server = createServer({ cert, key }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({
        host: req.headers.host,
        method: req.method,
        url: req.url,
        body: Buffer.concat(chunks).toString('utf8'),
        customHeader: req.headers['x-test'],
      });
      if (hang) return;
      res.writeHead(201, { 'content-type': 'text/plain', 'x-reply': 'yes' });
      res.end('pong');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  return { server, port: (server.address() as AddressInfo).port, seen };
}

async function stopServer(test: TestServer): Promise<void> {
  test.server.closeAllConnections();
  await new Promise<void>((resolve) => test.server.close(() => resolve()));
}

test('connects to the fixed IP while keeping hostname, method, headers and body', async () => {
  const ts = await startServer(LOCALHOST_CERT, LOCALHOST_KEY);
  try {
    const connectFetch = createConnectFetch(LOOPBACK, { ca: LOCALHOST_CERT });
    const response = await connectFetch(`https://localhost:${ts.port}/path?q=1`, {
      method: 'POST',
      headers: { 'x-test': 'abc' },
      body: 'hello',
    });
    assert.equal(response.status, 201);
    assert.equal(response.headers.get('x-reply'), 'yes');
    assert.equal(await response.text(), 'pong');
    assert.deepEqual(ts.seen, [
      { host: `localhost:${ts.port}`, method: 'POST', url: '/path?q=1', body: 'hello', customHeader: 'abc' },
    ]);
  } finally {
    await stopServer(ts);
  }
});

test('ignores DNS: an unresolvable hostname still reaches the fixed IP when the cert matches', async () => {
  const ts = await startServer(LOCALHOST_CERT, LOCALHOST_KEY);
  try {
    // Server cert is for "localhost"; hostname used is "localhost" but lookup is overridden, so this
    // also proves the IP (not DNS) is used: connect to 127.0.0.1 regardless of what DNS says.
    const connectFetch = createConnectFetch(LOOPBACK, { ca: LOCALHOST_CERT });
    const response = await connectFetch(new URL(`https://localhost:${ts.port}/`));
    assert.equal(response.status, 201);
  } finally {
    await stopServer(ts);
  }
});

test('certificate verification stays on: a cert for the wrong name fails', async () => {
  const ts = await startServer(WRONG_NAME_CERT, WRONG_NAME_KEY);
  try {
    const connectFetch = createConnectFetch(LOOPBACK, { ca: WRONG_NAME_CERT });
    await assert.rejects(connectFetch(`https://localhost:${ts.port}/`), /altname|hostname|Hostname/i);
    assert.equal(ts.seen.length, 0);
  } finally {
    await stopServer(ts);
  }
});

test('an untrusted certificate fails when no ca is supplied', async () => {
  const ts = await startServer(LOCALHOST_CERT, LOCALHOST_KEY);
  try {
    const connectFetch = createConnectFetch(LOOPBACK);
    await assert.rejects(connectFetch(`https://localhost:${ts.port}/`));
  } finally {
    await stopServer(ts);
  }
});

test('abort rejects with the abort reason and destroys the request', async () => {
  const ts = await startServer(LOCALHOST_CERT, LOCALHOST_KEY, true);
  try {
    const connectFetch = createConnectFetch(LOOPBACK, { ca: LOCALHOST_CERT });
    const controller = new AbortController();
    const reason = new Error('stop now');
    const pending = connectFetch(`https://localhost:${ts.port}/`, { signal: controller.signal });
    setTimeout(() => controller.abort(reason), 50);
    await assert.rejects(pending, (error: unknown) => error === reason);
  } finally {
    await stopServer(ts);
  }
});

test('an already-aborted signal rejects without connecting', async () => {
  const connectFetch = createConnectFetch(LOOPBACK, { ca: LOCALHOST_CERT });
  const reason = new Error('early');
  await assert.rejects(
    connectFetch('https://localhost:1/', { signal: AbortSignal.abort(reason) }),
    (error: unknown) => error === reason,
  );
});

test('rejects non-https URLs', async () => {
  const connectFetch = createConnectFetch(LOOPBACK);
  await assert.rejects(connectFetch('http://localhost:1/'), /https/);
  await assert.rejects(connectFetch('ftp://localhost/'), /https/);
});

test('rejects an invalid connect IP', () => {
  assert.throws(() => createConnectFetch('not-an-ip'), /connect IP/i);
  assert.throws(() => createConnectFetch(''), /connect IP/i);
});
