import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import type { NetworkInterfaceInfo } from 'node:os';
import { test } from 'node:test';
import { createClientGate, DEFAULT_WEB_CLIENT_NETS } from './client-gate.js';
import { createConnectionGuard } from './connection-guard.js';

/** keg-bullpen's gateway: host-network Caddy reaches the published port through it. */
const PROXY = '172.24.0.1';

function request(peer: string | undefined, forwardedFor?: string): IncomingMessage {
  const headers = forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor };
  return { headers, socket: { remoteAddress: peer } } as unknown as IncomingMessage;
}

test('BULLPEN-89: the gate admits the home network and Tailscale and refuses containers, loopback and forged headers', () => {
  const allow = createClientGate(DEFAULT_WEB_CLIENT_NETS, [PROXY]);
  const cases: [string, string | undefined, string | undefined, boolean][] = [
    ['phone on the home network, via the proxy', PROXY, '192.168.0.42', true],
    ['Mac on Tailscale, via the proxy', `::ffff:${PROXY}`, '100.101.102.103', true],
    ['Tailscale IPv6, via the proxy', PROXY, 'fd7a:115c:a1e0::1', true],
    ['only the proxy\'s last entry counts', PROXY, '172.27.0.2, 192.168.0.42', true],
    ['a container through the proxy (coordinator, prototype)', PROXY, '172.27.0.2', false],
    ['a Docker 192.168 pool through the proxy', PROXY, '192.168.16.2', false],
    ['a container claiming the home network before the proxy\'s entry', PROXY, '192.168.0.42, 172.30.0.5', false],
    ['the public internet through the proxy', PROXY, '203.0.113.9', false],
    ['the proxy with no forwarded address', PROXY, undefined, false],
    ['a garbage forwarded address', PROXY, 'unknown', false],
    ['another container forging the home network', '172.24.0.7', '192.168.0.42', false],
    ['a coordinator on loopback forging it', '127.0.0.1', '192.168.0.42', false],
    ['a direct home-network peer, not the proxy', '192.168.0.42', undefined, false],
    ['a socket with no address', undefined, '192.168.0.42', false],
  ];
  for (const [label, peer, forwardedFor, expected] of cases) {
    assert.equal(allow(request(peer, forwardedFor)), expected, label);
  }
  assert.equal(createClientGate(DEFAULT_WEB_CLIENT_NETS, [])(request(PROXY, '192.168.0.42')), false, 'no proxy configured');
});

test('BULLPEN-89 (directive #23): the connection guard limits other containers to botkit routes, drops Bullpen itself, also on networks attached later, and lets the host through', () => {
  const v4 = (address: string, cidr: string): NetworkInterfaceInfo => ({ address, cidr, netmask: '', family: 'IPv4', mac: '', internal: false });
  const interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {
    lo: [{ address: '127.0.0.1', cidr: '127.0.0.1/8', netmask: '', family: 'IPv4', mac: '', internal: true }],
    eth0: [v4('172.27.0.2', '172.27.0.2/16'), { address: 'fe80::1', cidr: 'fe80::1/64', netmask: '', family: 'IPv6', mac: '', internal: false, scopeid: 2 }],
    eth1: [v4('172.30.0.3', '172.30.0.3/16')],
  };
  let current: NodeJS.Dict<NetworkInterfaceInfo[]> = { lo: interfaces['lo'] ?? [] };
  const allow = createConnectionGuard(['172.27.0.1'], () => current);
  assert.equal(allow('172.30.0.2'), 'all', 'before the networks are attached');
  current = interfaces;
  const cases: [string, string | undefined, 'all' | 'botkit' | 'none'][] = [
    ['the host through keg-bullpen\'s gateway, the trusted proxy (Caddy, Keg)', '::ffff:172.27.0.1', 'all'],
    ['the host through keg-botkit\'s gateway', '172.30.0.1', 'all'],
    // Release fix: botkit's own container address must not be dropped.
    ['botkit on keg-botkit', '172.30.0.2', 'botkit'],
    ['botkit, IPv4-mapped', '::ffff:172.30.0.2', 'botkit'],
    ['a container attached to Bullpen\'s network later', '172.27.0.5', 'botkit'],
    ['a coordinator on loopback', '127.0.0.1', 'none'],
    ['a coordinator on IPv6 loopback', '::1', 'none'],
    ['a coordinator on Bullpen\'s keg-bullpen address', '172.27.0.2', 'none'],
    ['a coordinator on Bullpen\'s keg-botkit address', '::ffff:172.30.0.3', 'none'],
    ['a link-local peer (left to the HTTP checks)', 'fe80::2', 'all'],
    ['a socket with no address', undefined, 'none'],
  ];
  for (const [label, peer, expected] of cases) assert.equal(allow(peer), expected, label);
});
