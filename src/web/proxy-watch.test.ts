import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { NetworkInterfaceInfo } from 'node:os';
import { test } from 'node:test';
import { createHealthServer } from '../health.js';
import type { WebDeps } from '../health.js';
import type { NewEvent } from '../store/events.js';
import { openDatabase } from '../store/db.js';
import { createClientGate, DEFAULT_WEB_CLIENT_NETS } from './client-gate.js';
import { createProxyWatch, untrustedProxyMessage } from './proxy-watch.js';

const TRUSTED_PROXY = '172.27.0.1';
const MOVED_GATEWAY = '172.30.0.1';
const HOME_PHONE = '192.168.0.42';
const NOW_MS = 1_000_000;

const v4 = (address: string, cidr: string): NetworkInterfaceInfo => ({ address, cidr, netmask: '', family: 'IPv4', mac: '', internal: false });
const INTERFACES: NodeJS.Dict<NetworkInterfaceInfo[]> = { eth0: [v4('172.27.0.2', '172.27.0.2/16')], eth1: [v4('172.30.0.3', '172.30.0.3/16')] };

function request(peer: string, forwardedFor?: string): IncomingMessage {
  const headers = forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor };
  return { headers, socket: { remoteAddress: peer } } as unknown as IncomingMessage;
}

test('BULLPEN-113: a gateway that is not the trusted proxy stays refused and is reported once per address per day, with the fix', () => {
  const events: NewEvent[] = [];
  let now = new Date('2026-12-10T10:00:00Z');
  const watch = createProxyWatch({ trustedProxies: [TRUSTED_PROXY], interfaces: () => INTERFACES, now: () => now, record: (event) => events.push(event) });
  const gate = createClientGate(DEFAULT_WEB_CLIENT_NETS, [TRUSTED_PROXY]);
  const moved = request(MOVED_GATEWAY, HOME_PHONE);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal(gate(moved), false, 'still refused');
    watch.observe(moved);
  }
  assert.equal(events.length, 1, 'one event for three refusals');
  assert.equal(events[0]?.kind, 'error');
  assert.deepEqual(events[0]?.payload, { stage: 'untrusted_proxy', message: untrustedProxyMessage(MOVED_GATEWAY) });
  assert.match(untrustedProxyMessage(MOVED_GATEWAY), /^proxy at 172\.30\.0\.1 is not trusted; add it to BULLPEN_TRUSTED_PROXY in Keg/);
  assert.deepEqual(watch.warnings(), [untrustedProxyMessage(MOVED_GATEWAY)]);
  now = new Date('2026-12-11T00:30:00Z');
  assert.deepEqual(watch.warnings(), [], 'yesterday\'s warning is gone');
  watch.observe(moved);
  assert.equal(events.length, 2, 'a new day reports again');
});

test('BULLPEN-113: peers that are not an untrusted gateway with X-Forwarded-For raise no event', () => {
  const events: NewEvent[] = [];
  const watch = createProxyWatch({ trustedProxies: [TRUSTED_PROXY], interfaces: () => INTERFACES, now: () => new Date(), record: (event) => events.push(event) });
  const cases: [string, IncomingMessage][] = [
    ['the trusted proxy', request(TRUSTED_PROXY, HOME_PHONE)],
    ['a gateway sending no X-Forwarded-For', request(MOVED_GATEWAY)],
    ['a container, not a gateway', request('172.30.0.9', HOME_PHONE)],
    ['a LAN peer forging the header', request('192.168.0.77', HOME_PHONE)],
  ];
  for (const [label, req] of cases) {
    watch.observe(req);
    assert.equal(events.length, 0, label);
  }
});

test('BULLPEN-113: the web 403 stays, the watch hears about it, and /readyz?deep=1 shows the warning', async () => {
  const db = openDatabase(':memory:');
  const observed: IncomingMessage[] = [];
  const warning = untrustedProxyMessage(MOVED_GATEWAY);
  const web: WebDeps = { publicOrigin: '', allowClient: () => false, proxyWatch: { observe: (req) => observed.push(req), warnings: () => [warning] }, auth: { db, now: () => new Date() }, stream: {} as never };
  const server = createHealthServer({ startedAt: NOW_MS, isDbOk: () => true, lastPollOkAt: () => undefined, lastSchedulerTickAt: () => undefined, now: () => NOW_MS, web });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  web.publicOrigin = base;
  try {
    assert.equal((await fetch(`${base}/`)).status, 403);
    assert.equal(observed.length, 1);
    const deep: { warnings?: string[] } = await (await fetch(`${base}/readyz?deep=1`)).json();
    assert.deepEqual(deep.warnings, [warning]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});
