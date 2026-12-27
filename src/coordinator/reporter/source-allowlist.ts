import { BlockList, isIP } from 'node:net';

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
