import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { WebAuthDeps } from './auth.js';
import { findSession } from './sessions.js';
import type { EventStream } from './stream.js';

export const STREAM_PATH = '/api/stream';
const QUERY_SEPARATOR = '?';
const UNAUTHORIZED_RESPONSE = 'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
const FORBIDDEN_RESPONSE = 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
const UNAVAILABLE_RESPONSE = 'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
const NOT_FOUND_RESPONSE = 'HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

export interface UpgradeDeps {
  auth: WebAuthDeps;
  stream: EventStream;
  /** The only Origin a browser upgrade may carry: BULLPEN_PUBLIC_URL's origin (blocks cross-site WebSocket hijacking). */
  allowedOrigin: string;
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
 * The HTTP `upgrade` event. Deny by default, like the web router: the Origin must be BULLPEN_PUBLIC_URL's (else
 * 403), then the session cookie is checked before the path (else 401), then the stream caps (else 503: at most
 * 10 streams, 3 per session), each before any WebSocket frame is sent.
 */
export function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, deps: UpgradeDeps): void {
  socket.on('error', () => socket.destroy());
  if (req.headers.origin !== deps.allowedOrigin) return reject(socket, FORBIDDEN_RESPONSE);
  const session = findSession(deps.auth.db, req.headers.cookie, deps.auth.now());
  if (session === undefined) return reject(socket, UNAUTHORIZED_RESPONSE);
  if (targetPath(req.url) !== STREAM_PATH) return reject(socket, NOT_FOUND_RESPONSE);
  if (!deps.stream.hasRoom(session.idHash)) return reject(socket, UNAVAILABLE_RESPONSE);
  // The stream keeps the session's hash and expiry and re-checks them before each batch and ping.
  deps.stream.acceptUpgrade(req, socket, head, session);
}
