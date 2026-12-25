import { BlockList, isIP } from 'node:net';
import type { NetworkInterfaceInfo } from 'node:os';
import { plainAddress } from './client-gate.js';

const IPV4_BITS = 32;
const LINK_LOCAL_V6 = /^fe[89ab]/i;

export type PeerAccess = 'all' | 'botkit' | 'none';

export type ConnectionGuard = (remoteAddress: string | undefined) => PeerAccess;

function family(address: string): 'ipv4' | 'ipv6' | undefined {
  const kind = isIP(address);
  if (kind === 4) return 'ipv4';
  if (kind === 6) return 'ipv6';
  return undefined;
}

function firstAddressV4(address: string, prefix: number): string {
  const value = address.split('.').reduce((total, part) => total * 256 + Number(part), 0);
  const size = 2 ** (IPV4_BITS - prefix);
  const first = Math.floor(value / size) * size + 1;
  return [24, 16, 8, 0].map((shift) => Math.floor(first / 2 ** shift) % 256).join('.');
}

type Interfaces = NodeJS.Dict<NetworkInterfaceInfo[]>;

interface PeerLists {
  own: BlockList;
  containers: BlockList;
  allowed: BlockList;
}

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

export function isDockerGateway(remoteAddress: string | undefined, interfaces: () => Interfaces): boolean {
  const address = plainAddress(remoteAddress ?? '');
  const kind = family(address);
  if (kind === undefined) return false;
  return buildLists([], interfaces()).allowed.check(address, kind);
}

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
