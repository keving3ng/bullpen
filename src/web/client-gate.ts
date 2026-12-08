import type { IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

/**
 * BULLPEN-89: who may read the open page. Kevin's phone and Mac reach it from the home network or Tailscale;
 * containers (coordinators in Bullpen's own container, prototypes, other Keg services) come from Docker
 * networks (172.16.0.0/12) and are refused, because the page shows Kevin's chats with Leon.
 * BULLPEN_WEB_CLIENT_NETS overrides the default.
 */
export const DEFAULT_WEB_CLIENT_NETS = ['192.168.0.0/16', '100.64.0.0/10', 'fd7a:115c:a1e0::/48'] as const;
const LOOPBACK_V4 = '127.0.0.0';
const LOOPBACK_V4_PREFIX = 8;
const MAPPED_V4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;
const FORWARDED_FOR_SEPARATOR = ',';
const CIDR_SEPARATOR = '/';

/** `::ffff:a.b.c.d` (an IPv4 client on a dual-stack socket) as `a.b.c.d`; anything else unchanged. */
function plainAddress(address: string): string {
  return MAPPED_V4.exec(address)?.[1] ?? address;
}

/** The last X-Forwarded-For entry: the one Keg's proxy (Caddy) sets; a client can only add entries before it. */
function lastForwardedFor(req: IncomingMessage): string | undefined {
  const header = req.headers['x-forwarded-for'];
  const value = Array.isArray(header) ? header.at(-1) : header;
  if (value === undefined) return undefined;
  return value.split(FORWARDED_FOR_SEPARATOR).at(-1)?.trim();
}

/** The address of the browser: the proxy's X-Forwarded-For entry, or the socket's peer when there is none. */
export function clientAddress(req: IncomingMessage): string {
  return plainAddress(lastForwardedFor(req) ?? req.socket.remoteAddress ?? '');
}

/** Adds one `address/prefix` to `list`; throws on anything else. */
function addNet(list: BlockList, net: string): void {
  const [address = '', prefixText = ''] = net.trim().split(CIDR_SEPARATOR);
  const family = isIP(address);
  const prefix = Number(prefixText);
  const max = family === 4 ? 32 : 128;
  if (family === 0 || !/^\d{1,3}$/.test(prefixText) || prefix > max) throw new Error(`not a network: ${net}`);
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

/** Every address of this container's own interfaces (loopback included). */
export function ownAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap((entries) => (entries ?? []).map((entry) => entry.address));
}

export type ClientGate = (req: IncomingMessage) => boolean;

/**
 * True when a web request may be answered. A request whose socket peer is loopback or one of this container's
 * own addresses is refused whatever it says (a coordinator here could forge X-Forwarded-For); otherwise the
 * browser's address (clientAddress) must be inside `nets`.
 */
export function createClientGate(nets: readonly string[], own: readonly string[] = ownAddresses()): ClientGate {
  const allowed = parseClientNets(nets);
  const local = new BlockList();
  local.addSubnet(LOOPBACK_V4, LOOPBACK_V4_PREFIX, 'ipv4');
  for (const address of own.map(plainAddress)) {
    const family = isIP(address);
    if (family !== 0) local.addAddress(address, family === 4 ? 'ipv4' : 'ipv6');
  }
  local.addAddress('::1', 'ipv6');
  return (req) => {
    const peer = plainAddress(req.socket.remoteAddress ?? '');
    if (isIP(peer) === 0 || inList(local, peer)) return false;
    return inList(allowed, clientAddress(req));
  };
}
