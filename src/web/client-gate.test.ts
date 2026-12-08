import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { test } from 'node:test';
import { createClientGate, DEFAULT_WEB_CLIENT_NETS } from './client-gate.js';

const OWN = ['127.0.0.1', '::1', '172.27.0.2', '172.24.0.3'];
const PROXY = '172.24.0.9';

function request(peer: string | undefined, forwardedFor?: string): IncomingMessage {
  const headers = forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor };
  return { headers, socket: { remoteAddress: peer } } as unknown as IncomingMessage;
}

test('BULLPEN-89: the gate admits the home network and Tailscale and refuses containers, loopback and forged headers', () => {
  const allow = createClientGate(DEFAULT_WEB_CLIENT_NETS, OWN);
  const cases: [string, string | undefined, string | undefined, boolean][] = [
    ['phone on the home network, via the proxy', PROXY, '192.168.0.42', true],
    ['Mac on Tailscale, via the proxy', PROXY, '100.101.102.103', true],
    ['Tailscale IPv6, via the proxy', PROXY, 'fd7a:115c:a1e0::1', true],
    ['home network, direct, IPv4-mapped', '::ffff:192.168.0.42', undefined, true],
    ['only the proxy\'s last entry counts', PROXY, '172.27.0.2, 192.168.0.42', true],
    ['a container through the proxy (coordinator, prototype)', PROXY, '172.27.0.2', false],
    ['a container claiming the home network before the proxy\'s entry', PROXY, '192.168.0.42, 172.30.0.5', false],
    ['the public internet through the proxy', PROXY, '203.0.113.9', false],
    ['the proxy with no forwarded address', PROXY, undefined, false],
    ['a garbage forwarded address', PROXY, 'unknown', false],
    ['coordinator on loopback forging the home network', '127.0.0.1', '192.168.0.42', false],
    ['coordinator on another loopback address', '127.0.0.2', '192.168.0.42', false],
    ['coordinator on IPv6 loopback', '::1', '192.168.0.42', false],
    ['coordinator on this container\'s own address', '172.27.0.2', '192.168.0.42', false],
    ['coordinator on this container\'s own mapped address', '::ffff:172.24.0.3', '100.101.102.103', false],
    ['a socket with no address', undefined, '192.168.0.42', false],
  ];
  for (const [label, peer, forwardedFor, expected] of cases) {
    assert.equal(allow(request(peer, forwardedFor)), expected, label);
  }
});
