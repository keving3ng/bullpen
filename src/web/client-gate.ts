import type { IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';

/**
 * BULLPEN-89: who may read the open page. Kevin's phone and Mac reach it from the home network or Tailscale;
 * containers (coordinators in Bullpen's own container, prototypes, other Keg services) come from Docker
 * networks (172.16.0.0/12) and are refused, because the page shows Kevin's chats with Leon.
 * BULLPEN_WEB_CLIENT_NETS overrides the default (narrow, so it never overlaps Docker's 192.168.x pools).
 */
export const DEFAULT_WEB_CLIENT_NETS = ['192.168.0.0/24', '100.64.0.0/10', 'fd7a:115c:a1e0::/48'] as const;
const MAPPED_V4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;
const FORWARDED_FOR_SEPARATOR = ',';
const CIDR_SEPARATOR = '/';

/** `::ffff:a.b.c.d` (an IPv4 client on a dual-stack socket) as `a.b.c.d`; anything else unchanged. */
export function plainAddress(address: string): string {
  return MAPPED_V4.exec(address)?.[1] ?? address;
}

/** The last X-Forwarded-For entry: when the peer is Keg's proxy (Caddy), the one it sets; a client can only add entries before it. */
function lastForwardedFor(req: IncomingMessage): string | undefined {
  const header = req.headers['x-forwarded-for'];
  const value = Array.isArray(header) ? header.at(-1) : header;
  if (value === undefined) return undefined;
  return value.split(FORWARDED_FOR_SEPARATOR).at(-1)?.trim();
}

/** The address of the browser as the proxy reports it; meaningful only for a request the gate admitted. */
export function clientAddress(req: IncomingMessage): string {
  return plainAddress(lastForwardedFor(req) ?? '');
}

/** Adds one `address/prefix` to `list`; throws on anything else. */
function addNet(list: BlockList, net: string): void {
  const [address = '', prefixText = '', ...rest] = net.trim().split(CIDR_SEPARATOR);
  const family = isIP(address);
  const prefix = Number(prefixText);
  const max = family === 4 ? 32 : 128;
  if (rest.length > 0 || family === 0 || !/^\d{1,3}$/.test(prefixText) || prefix > max) throw new Error(`not a network: ${net}`);
  list.addSubnet(address, prefix, family === 4 ? 'ipv4' : 'ipv6');
}

/** Throws on the first entry that is not `address/prefix`; used by config to refuse a bad BULLPEN_WEB_CLIENT_NETS. */
export function parseClientNets(nets: readonly string[]): BlockList {
  const list = new BlockList();
  for (const net of nets) addNet(list, net);
  return list;
}

function inList(list: BlockList, address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return list.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

export type ClientGate = (req: IncomingMessage) => boolean;

/**
 * True when a web request may be answered. Only Keg's proxy is listened to: the socket peer must be one of
 * `trustedProxies` (BULLPEN_TRUSTED_PROXY), because any other container can write any X-Forwarded-For it likes.
 * The browser's address the proxy reports must then be inside `nets`, so a container going through the proxy is
 * still refused. With no trusted proxy configured, everything is refused.
 */
export function createClientGate(nets: readonly string[], trustedProxies: readonly string[]): ClientGate {
  const allowed = parseClientNets(nets);
  const proxies = new BlockList();
  for (const address of trustedProxies.map(plainAddress)) {
    const family = isIP(address);
    if (family !== 0) proxies.addAddress(address, family === 4 ? 'ipv4' : 'ipv6');
  }
  return (req) => inList(proxies, plainAddress(req.socket.remoteAddress ?? '')) && inList(allowed, clientAddress(req));
}
