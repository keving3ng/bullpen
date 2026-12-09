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
  /** BULLPEN_PUBLIC_URL's origin: the only Host and the only Origin an upgrade may carry. */
  publicOrigin: string;
  /** Refuses containers and anything outside the home network and Tailscale (client-gate.ts). */
  allowClient: ClientGate;
  /** A stream opened with a chat session also carries the chat (chat-privacy.ts); without one it does not. */
  auth: WebAuthDeps;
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
 * The HTTP `upgrade` event. Deny by default, like the web router: the Host and the Origin must both be
 * BULLPEN_PUBLIC_URL's and the client must pass the gate (else 403; DNS rebinding, cross-site WebSocket
 * hijacking, containers), then the path (else 404),
 * then the stream caps (else 503: at most 10 streams, 5 per client), each before any WebSocket frame is sent.
 */
export function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, deps: UpgradeDeps): void {
  socket.on('error', () => socket.destroy());
  if (!isPublicHost(req, deps.publicOrigin) || !deps.allowClient(req)) return reject(socket, FORBIDDEN_RESPONSE);
  if (req.headers.origin !== deps.publicOrigin) return reject(socket, FORBIDDEN_RESPONSE);
  if (targetPath(req.url) !== STREAM_PATH) return reject(socket, NOT_FOUND_RESPONSE);
  const key = clientAddress(req);
  if (!deps.stream.hasRoom(key)) return reject(socket, UNAVAILABLE_RESPONSE);
  deps.stream.acceptUpgrade(req, socket, head, key, findSession(deps.auth.db, req.headers.cookie, deps.auth.now()));
}
