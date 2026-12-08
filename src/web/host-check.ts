import type { IncomingMessage } from 'node:http';

/**
 * BULLPEN-89: the open page answers only requests addressed to BULLPEN_PUBLIC_URL's host. A hostile website
 * that points its own name at Jonas (DNS rebinding) makes the browser send that name as Host, so it is refused.
 * `publicOrigin` is an https origin; its `host` has no default port, as a browser sends it.
 */
export function isPublicHost(req: IncomingMessage, publicOrigin: string): boolean {
  const host = req.headers.host;
  return host !== undefined && host.toLowerCase() === new URL(publicOrigin).host;
}
