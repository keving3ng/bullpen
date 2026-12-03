import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { hasSession } from './auth.js';
import type { WebAuthDeps } from './auth.js';
import type { EventStream } from './stream.js';

export const STREAM_PATH = '/api/stream';
const QUERY_SEPARATOR = '?';
const UNAUTHORIZED_RESPONSE = 'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
const NOT_FOUND_RESPONSE = 'HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

export interface UpgradeDeps {
  auth: WebAuthDeps;
  stream: EventStream;
}

function targetPath(target: string | undefined): string {
  const raw = target ?? '/';
  const index = raw.indexOf(QUERY_SEPARATOR);
  return index === -1 ? raw : raw.slice(0, index);
}

/** Writes the status line, then destroys the socket once it is flushed. */
function reject(socket: Duplex, response: string): void {
  socket.once('finish', () => socket.destroy());
  socket.end(response);
}

/**
 * The HTTP `upgrade` event. Deny by default, like the web router: the session cookie is checked before the
 * path, and a request without one gets a 401 and a closed socket before any WebSocket frame is sent.
 */
export function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, deps: UpgradeDeps): void {
  socket.on('error', () => socket.destroy());
  if (!hasSession(req, deps.auth)) return reject(socket, UNAUTHORIZED_RESPONSE);
  if (targetPath(req.url) !== STREAM_PATH) return reject(socket, NOT_FOUND_RESPONSE);
  deps.stream.acceptUpgrade(req, socket, head);
}
