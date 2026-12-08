import { BlockList, isIP } from 'node:net';
import type { NetworkInterfaceInfo } from 'node:os';
import { plainAddress } from './client-gate.js';

/**
 * BULLPEN-89, Kevin's directive #23: the second layer in front of the open page. Keg's proxy (Caddy, on Jonas's
 * host network), Keg's health watch and botkit all reach Bullpen's port through the host, so the socket peer is
 * the gateway of one of Bullpen's Docker networks. Every other peer on those networks is another container
 * (Workbench today, anything attached later), and loopback or Bullpen's own addresses are its coordinators.
 * Those connections are destroyed as they are accepted, before a byte of the request is read, so they never
 * reach the HTTP checks at all (client-gate.ts is the first layer). Docker's network isolation already keeps
 * containers on other networks away.
 *
 * A network's gateway is taken to be its first address (Docker's default); addresses in BULLPEN_TRUSTED_PROXY are
 * always let through. IPv6 link-local networks are left to the HTTP checks. The interfaces are read again for
 * every connection, so a network attached after startup is covered too.
 */
const IPV4_BITS = 32;
const LINK_LOCAL_V6 = /^fe[89ab]/i;

export type ConnectionGuard = (remoteAddress: string | undefined) => boolean;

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

/** The peers to refuse and the ones always let through, from the interfaces as they are now. */
function buildLists(trustedProxies: readonly string[], interfaces: Interfaces): { refused: BlockList; allowed: BlockList } {
  const refused = new BlockList();
  const allowed = new BlockList();
  refused.addSubnet('127.0.0.0', 8, 'ipv4');
  refused.addAddress('::1', 'ipv6');
  for (const address of trustedProxies.map(plainAddress)) {
    const kind = family(address);
    if (kind !== undefined) allowed.addAddress(address, kind);
  }
  for (const info of Object.values(interfaces).flat()) {
    if (info === undefined || info.internal) continue;
    const kind = family(info.address);
    if (kind === undefined) continue;
    refused.addAddress(info.address, kind);
    const prefix = Number(info.cidr?.split('/')[1]);
    if (!Number.isInteger(prefix) || (kind === 'ipv6' && LINK_LOCAL_V6.test(info.address))) continue;
    refused.addSubnet(info.address, prefix, kind);
    if (kind === 'ipv4' && prefix < IPV4_BITS) allowed.addAddress(firstAddressV4(info.address, prefix), 'ipv4');
  }
  return { refused, allowed };
}

/** Builds the guard from Bullpen's own interfaces (os.networkInterfaces, read per connection) and BULLPEN_TRUSTED_PROXY. */
export function createConnectionGuard(trustedProxies: readonly string[], interfaces: () => Interfaces): ConnectionGuard {
  return (remoteAddress) => {
    const address = plainAddress(remoteAddress ?? '');
    const kind = family(address);
    if (kind === undefined) return false;
    const { refused, allowed } = buildLists(trustedProxies, interfaces());
    if (allowed.check(address, kind)) return true;
    return !refused.check(address, kind);
  };
}
