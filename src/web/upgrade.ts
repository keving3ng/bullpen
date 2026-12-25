import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { clientAddress } from './client-gate.js';
import type { ClientGate } from './client-gate.js';
import type { WebAuthDeps } from './auth.js';
import { findSession } from './sessions.js';
import { isPublicHost } from './host-check.js';
import type { EventStream } from './stream.js';

export const STREAM_PATH = '/api/stream';
const QUERY_SEPARATOR = '?';
const FORBIDDEN_RESPONSE = 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
const UNAVAILABLE_RESPONSE = 'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
const NOT_FOUND_RESPONSE = 'HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

export interface UpgradeDeps {
  stream: EventStream;
  publicOrigin: string;
  allowClient: ClientGate;
  auth: WebAuthDeps;
}

function targetPath(target: string | undefined): string {
  const raw = target ?? '/';
  const index = raw.indexOf(QUERY_SEPARATOR);
  return index === -1 ? raw : raw.slice(0, index);
}

function reject(socket: Duplex, response: string): void {
  socket.once('finish', () => socket.destroy());
  socket.end(response);
}

export function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, deps: UpgradeDeps): void {
  socket.on('error', () => socket.destroy());
  if (!isPublicHost(req, deps.publicOrigin) || !deps.allowClient(req)) return reject(socket, FORBIDDEN_RESPONSE);
  if (req.headers.origin !== deps.publicOrigin) return reject(socket, FORBIDDEN_RESPONSE);
  if (targetPath(req.url) !== STREAM_PATH) return reject(socket, NOT_FOUND_RESPONSE);
  const key = clientAddress(req);
  if (!deps.stream.hasRoom(key)) return reject(socket, UNAVAILABLE_RESPONSE);
  deps.stream.acceptUpgrade(req, socket, head, key, findSession(deps.auth.db, req.headers.cookie, deps.auth.now()));
}
