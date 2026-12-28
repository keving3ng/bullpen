import { BlockList, isIP } from 'node:net';
import type { NetworkInterfaceInfo } from 'node:os';

const WILDCARD_HOSTS: ReadonlySet<string> = new Set(['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0', '*']);
const IPV4 = 4;

export function isWildcardHost(host: string): boolean {
  return WILDCARD_HOSTS.has(host);
}

function familyOf(address: string): 'ipv4' | 'ipv6' {
  return isIP(address) === IPV4 ? 'ipv4' : 'ipv6';
}

function addSource(list: BlockList, source: string): void {
  const [address = '', prefix, ...rest] = source.split('/');
  if (isIP(address) === 0 || rest.length > 0) throw new Error(`${source} is not an IP address or a CIDR range`);
  if (prefix === undefined) {
    list.addAddress(address, familyOf(address));
    return;
  }
  if (!/^[1-9]\d{0,2}$/.test(prefix)) throw new Error(`${source} needs a prefix length of 1 or more`);
  list.addSubnet(address, Number(prefix), familyOf(address));
}

export function sourceAllowlist(sources: readonly string[]): BlockList {
  if (sources.length === 0) throw new Error('the source allowlist is empty');
  const list = new BlockList();
  for (const source of sources) addSource(list, source);
  return list;
}

export function isAllowedSource(list: BlockList, address: string | undefined): boolean {
  if (address === undefined || isIP(address) === 0) return false;
  return list.check(address, familyOf(address));
}

export const AUTO_BIND = 'auto';

export type Interfaces = () => NodeJS.Dict<NetworkInterfaceInfo[]>;

export function autoBindHost(sources: readonly string[], interfaces: Interfaces, named = 'BULLPEN_AGENT_SOURCES'): string {
  const list = sourceAllowlist(sources);
  const listed = Object.values(interfaces()).flatMap((entries) => entries ?? []).filter((entry) => isAllowedSource(list, entry.address));
  const outward = listed.filter((entry) => !entry.internal);
  const matches = [...new Set((outward.length > 0 ? outward : listed).map((entry) => entry.address))];
  const [only] = matches;
  if (only !== undefined && matches.length === 1) return only;
  const found = matches.length === 0 ? 'none' : matches.join(', ');
  throw new Error(`BULLPEN_AGENT_BIND needs exactly one address of this host inside ${named}, found ${found}`);
}

function isBindRange(bind: string): boolean {
  return bind.includes('/');
}

export function assertBindRange(bind: string): void {
  if (isBindRange(bind)) sourceAllowlist([bind]);
}

export function bindHost(bind: string, sources: readonly string[], interfaces: Interfaces): string {
  if (bind === AUTO_BIND) return autoBindHost(sources, interfaces);
  if (isBindRange(bind)) return autoBindHost([bind], interfaces, bind);
  return bind;
}
