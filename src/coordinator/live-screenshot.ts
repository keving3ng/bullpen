import { chownSync, closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { join } from 'node:path';
import type { CoordUser } from '../config.js';
import { KILL_ALL_COORD_PROCESSES } from './coord-exec.js';
import type { CoordExec } from './coord-exec.js';
import type { LiveCheckDeps } from './live-check.js';
import { SerialQueue, withTimeout } from '../async.js';

type ScreenshotDeps = Pick<LiveCheckDeps, 'screenshot' | 'sendScreenshots'>;

export function screenshotDepsWhen(enabled: boolean, deps: ScreenshotDeps): ScreenshotDeps {
  return enabled ? deps : {};
}

const MAX_SHOT_BYTES = 8 * 1024 * 1024;
const WINDOW_SIZE = '1280,900';
const SHOT_FILE = 'shot.png';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const NO_SUCH_PROCESS = 'No such process';
export const SHOT_TIMEOUT_MS = 45_000;

export const NO_SCREENSHOT_USER = 'no dedicated screenshot user is configured (BULLPEN_SCREENSHOT_UID/GID): the browser never runs as a coordinator or as Bullpen';

export function chromiumArgs(dir: string, url: string, proxyPort: number): string[] {
  return [
    'env', `HOME=${dir}`, 'chromium', '--headless', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--disable-extensions', '--incognito', `--user-data-dir=${join(dir, 'profile')}`, `--window-size=${WINDOW_SIZE}`,
    `--proxy-server=http://127.0.0.1:${proxyPort}`, '--proxy-bypass-list=<-loopback>', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-background-networking', '--disable-component-update',
    '--disable-sync', '--no-pings', '--dump-dom', `--screenshot=${join(dir, SHOT_FILE)}`, url,
  ];
}

function hostOf(url: URL): string {
  return url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
}

function portOf(url: URL): string {
  return url.port !== '' ? url.port : url.protocol === 'https:' ? '443' : '80';
}

function allowedTarget(req: IncomingMessage, origin: URL): URL | undefined {
  try {
    const target = req.method === 'CONNECT' ? new URL(`https://${req.url ?? ''}`) : new URL(req.url ?? '');
    if (req.method === 'CONNECT' && origin.protocol !== 'https:') return undefined;
    if (req.method !== 'CONNECT' && target.protocol !== origin.protocol) return undefined;
    return target.hostname === origin.hostname && portOf(target) === portOf(origin) ? target : undefined;
  } catch {
    return undefined;
  }
}

const DENIED = 'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
const HOP_HEADERS = ['proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

function endToEnd(headers: IncomingMessage['headers']): IncomingMessage['headers'] {
  const named = String(headers.connection ?? '').split(',').map((name) => name.trim().toLowerCase());
  const drop = new Set([...HOP_HEADERS, ...named]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !drop.has(name.toLowerCase())));
}

export async function startOriginProxy(origin: string): Promise<{ port: number; close: () => Promise<void> }> {
  const allowed = new URL(origin);
  const sockets = new Set<Socket>();
  const track = (socket: Socket): Socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    return socket;
  };
  const server = createServer((req, res) => {
    const target = allowedTarget(req, allowed);
    if (target === undefined) {
      res.writeHead(403, { connection: 'close' }).end();
      return;
    }
    const upstream = httpRequest({ host: hostOf(target), port: portOf(target), method: req.method, path: `${target.pathname}${target.search}`, headers: endToEnd(req.headers) }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, endToEnd(answer.headers));
      answer.pipe(res);
    });
    upstream.on('socket', track);
    upstream.on('error', () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502, { connection: 'close' }).end();
    });
    req.pipe(upstream);
  });
  server.on('connection', track);
  server.on('connect', (req: IncomingMessage, client: Socket, head: Buffer) => {
    const target = allowedTarget(req, allowed);
    if (target === undefined) {
      client.end(DENIED);
      return;
    }
    const upstream = track(connect(Number(portOf(target)), hostOf(target), () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    }));
    upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy());
  });
  server.on('upgrade', (_req: IncomingMessage, client: Socket) => client.end(DENIED));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    }),
  };
}

function readShot(path: string): Uint8Array {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_SHOT_BYTES) throw new Error('the screenshot is not a regular file under 8 MiB');
    const bytes = readFileSync(fd);
    if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) throw new Error('the screenshot is not a PNG');
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function failure(result: { code: number; spawnError?: string }): Error {
  return new Error(`chromium exited ${result.code}${result.spawnError === undefined ? '' : ` (${result.spawnError})`}`);
}

async function killAll(exec: CoordExec, dir: string): Promise<void> {
  const result = await exec([...KILL_ALL_COORD_PROCESSES], dir);
  if (result.spawnError !== undefined) throw new Error(`could not stop the screenshot user's processes: ${result.spawnError}`);
  const unexpected = result.stderr.split('\n').filter((line) => line.trim() !== '' && !line.includes(NO_SUCH_PROCESS));
  if (unexpected.length > 0) throw new Error(`could not stop the screenshot user's processes: ${unexpected.join('; ')}`);
}

type ShotOptions = { exec: CoordExec; timeoutMs?: number };

async function renderDom(opts: ShotOptions, dir: string, url: string): Promise<string> {
  const proxy = await startOriginProxy(new URL(url).origin);
  try {
    const run = await withTimeout(opts.exec(chromiumArgs(dir, url, proxy.port), dir), opts.timeoutMs ?? SHOT_TIMEOUT_MS, 'chromium');
    if (run.code !== 0) throw failure(run);
    return run.stdout;
  } finally {
    await stopBrowser(opts.exec, dir, proxy);
  }
}

async function stopBrowser(exec: CoordExec, dir: string, proxy: { close: () => Promise<void> }): Promise<void> {
  try {
    await killAll(exec, dir);
  } finally {
    await proxy.close();
  }
}

export function createChromiumScreenshot(opts: { dataDir: string; user: CoordUser | undefined; exec: CoordExec; timeoutMs?: number }): (url: string) => Promise<{ png: Uint8Array; dom: string }> {
  const queue = new SerialQueue();
  const shoot = async (url: string, user: CoordUser): Promise<{ png: Uint8Array; dom: string }> => {
    const dir = mkdtempSync(join(opts.dataDir, 'live-shot-'));
    try {
      chownSync(dir, user.uid, user.gid);
      await killAll(opts.exec, dir);
      const dom = await renderDom(opts, dir, url);
      return { png: readShot(join(dir, SHOT_FILE)), dom };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  return (url) => {
    const user = opts.user;
    if (user === undefined) return Promise.reject(new Error(NO_SCREENSHOT_USER));
    return queue.run(() => shoot(url, user));
  };
}
