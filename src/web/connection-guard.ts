import { BlockList, isIP } from 'node:net';
import type { NetworkInterfaceInfo } from 'node:os';
import { plainAddress } from './client-gate.js';

/**
 * BULLPEN-89: the second layer in front of the open page. The reverse proxy and the deploy tool's health watch reach
 * Bullpen's port through the host, so their socket peer is the gateway of one of Bullpen's Docker networks: those
 * connections get every route (client-gate.ts still checks them). A companion bot container calls the
 * /internal/botkit/* routes over a shared Docker network, so its peer is its own container address. Any such
 * container (the bot, anything attached later) may reach only those routes, which need a bearer secret;
 * health.ts holds that per request. Loopback and Bullpen's own
 * addresses are its coordinators: those connections are destroyed as they are accepted, before a byte is read.
 * Docker's network isolation already keeps containers on other networks away.
 *
 * A network's gateway is taken to be its first address (Docker's default); addresses in BULLPEN_TRUSTED_PROXY are
 * always let through. IPv6 link-local networks are left to the HTTP checks. The interfaces are read again for
 * every connection, so a network attached after startup is covered too.
 */
const IPV4_BITS = 32;
const LINK_LOCAL_V6 = /^fe[89ab]/i;

/** What a peer may reach: every route, only botkit's routes, or nothing. */
export type PeerAccess = 'all' | 'botkit' | 'none';

export type ConnectionGuard = (remoteAddress: string | undefined) => PeerAccess;

function family(address: string): 'ipv4' | 'ipv6' | undefined {
  const kind = isIP(address);
  if (kind === 4) return 'ipv4';
  if (kind === 6) return 'ipv6';
  return undefined;
}

/** The first host address of an IPv4 network: Docker gives it to the bridge, i.e. the host. */
function firstAddressV4(address: string, prefix: number): string {
  const value = address.split('.').reduce((total, part) => total * 256 + Number(part), 0);
  const size = 2 ** (IPV4_BITS - prefix);
  const first = Math.floor(value / size) * size + 1;
  return [24, 16, 8, 0].map((shift) => Math.floor(first / 2 ** shift) % 256).join('.');
}

type Interfaces = NodeJS.Dict<NetworkInterfaceInfo[]>;

interface PeerLists {
  /** Loopback and Bullpen's own addresses. */
  own: BlockList;
  /** Bullpen's Docker networks: the other containers. */
  containers: BlockList;
  /** Gateways and trusted proxies. */
  allowed: BlockList;
}

/** The peer lists from the interfaces as they are now. */
function buildLists(trustedProxies: readonly string[], interfaces: Interfaces): PeerLists {
  const own = new BlockList();
  const containers = new BlockList();
  const allowed = new BlockList();
  own.addSubnet('127.0.0.0', 8, 'ipv4');
  own.addAddress('::1', 'ipv6');
  for (const address of trustedProxies.map(plainAddress)) {
    const kind = family(address);
    if (kind !== undefined) allowed.addAddress(address, kind);
  }
  for (const info of Object.values(interfaces).flat()) {
    if (info === undefined || info.internal) continue;
    const kind = family(info.address);
    if (kind === undefined) continue;
    own.addAddress(info.address, kind);
    const prefix = Number(info.cidr?.split('/')[1]);
    if (!Number.isInteger(prefix) || (kind === 'ipv6' && LINK_LOCAL_V6.test(info.address))) continue;
    containers.addSubnet(info.address, prefix, kind);
    if (kind === 'ipv4' && prefix < IPV4_BITS) allowed.addAddress(firstAddressV4(info.address, prefix), 'ipv4');
  }
  return { own, containers, allowed };
}

/**
 * BULLPEN-113: true when `remoteAddress` is the gateway of one of Bullpen's Docker networks, the address a reverse
 * proxy publishing the port arrives from. Trusted proxies are not consulted, so this also holds for a trusted one.
 */
export function isDockerGateway(remoteAddress: string | undefined, interfaces: () => Interfaces): boolean {
  const address = plainAddress(remoteAddress ?? '');
  const kind = family(address);
  if (kind === undefined) return false;
  return buildLists([], interfaces()).allowed.check(address, kind);
}

/** Builds the guard from Bullpen's own interfaces (os.networkInterfaces, read per connection) and BULLPEN_TRUSTED_PROXY. */
export function createConnectionGuard(trustedProxies: readonly string[], interfaces: () => Interfaces): ConnectionGuard {
  return (remoteAddress) => {
    const address = plainAddress(remoteAddress ?? '');
    const kind = family(address);
    if (kind === undefined) return 'none';
    const { own, containers, allowed } = buildLists(trustedProxies, interfaces());
    if (allowed.check(address, kind)) return 'all';
    if (own.check(address, kind)) return 'none';
    return containers.check(address, kind) ? 'botkit' : 'all';
  };
}
