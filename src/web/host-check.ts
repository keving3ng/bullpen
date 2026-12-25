import type { IncomingMessage } from 'node:http';

export function isPublicHost(req: IncomingMessage, publicOrigin: string): boolean {
  const host = req.headers.host;
  return host !== undefined && host.toLowerCase() === new URL(publicOrigin).host;
}
