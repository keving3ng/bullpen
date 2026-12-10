// BULLPEN-119: the reach table. Adding a guard or a required field? Add the caller or entry to the table in these
// tests; do not special-case it in the guard. Never loosen a guard to make a row pass: the guard fails closed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { NetworkInterfaceInfo } from 'node:os';
import { test } from 'node:test';
import { isRecord } from '../errors.js';
import { createHealthServer } from '../health.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { BOTKIT_PREFIX, BOTKIT_ROUTES } from './botkit-routes.js';
import { createConnectionGuard } from './connection-guard.js';

const BOTKIT_TOKEN = 'botkit-test-token';
const TRUSTED_PROXY = '172.27.0.1';
const BOTKIT_CONTAINER = '172.30.0.2';
const NOW_MS = 1_000_000;
const ANSWERED = [200, 400, 422];
/** The routes' method: botkit polls the outbox with GET and posts everything else. */
const GET_ROUTES: readonly string[] = [`${BOTKIT_PREFIX}outbox`];

const v4 = (address: string, cidr: string): NetworkInterfaceInfo => ({ address, cidr, netmask: '', family: 'IPv4', mac: '', internal: false });
const INTERFACES: NodeJS.Dict<NetworkInterfaceInfo[]> = { eth0: [v4('172.27.0.2', '172.27.0.2/16')], eth1: [v4('172.30.0.3', '172.30.0.3/16')] };

test('BULLPEN-119: every botkit route is in the table, and the guard chain admits botkit\'s container to each of them with its own bearer', async () => {
  const source = readFileSync(new URL('../../src/web/botkit-routes.ts', import.meta.url), 'utf8');
  const served = [...new Set([...source.matchAll(/\$\{BOTKIT_PREFIX\}(\w+)/g)].map((match) => `${BOTKIT_PREFIX}${match[1] ?? ''}`))].sort();
  assert.deepEqual(served, [...BOTKIT_ROUTES].sort(), 'src/web/botkit-routes.ts serves a route that BOTKIT_ROUTES lacks (or the reverse): add it to BOTKIT_ROUTES, which health.ts lets another container reach');
  const guard = createConnectionGuard([TRUSTED_PROXY], () => INTERFACES);
  assert.equal(guard(BOTKIT_CONTAINER), 'botkit', 'botkit\'s container address must reach botkit routes');
  const db = openDatabase(':memory:');
  const botkit = { db, redactor: new Redactor(), token: async () => BOTKIT_TOKEN, replies: {} as never, now: () => new Date() };
  const server = createHealthServer({ startedAt: NOW_MS, isDbOk: () => true, lastPollOkAt: () => undefined, lastSchedulerTickAt: () => undefined, now: () => NOW_MS, botkit, allowConnection: () => guard(BOTKIT_CONTAINER) });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const route of BOTKIT_ROUTES) {
      const isGet = GET_ROUTES.includes(route);
      const response = await fetch(`${base}${route}`, { method: isGet ? 'GET' : 'POST', headers: { authorization: `Bearer ${BOTKIT_TOKEN}`, 'content-type': 'application/json' }, ...(isGet ? {} : { body: '{}' }) });
      assert.ok(ANSWERED.includes(response.status), `${route} answered ${response.status}: the guard chain must admit botkit's container to it`);
      assert.equal((await fetch(`${base}${route}`, { method: isGet ? 'GET' : 'POST' })).status, 401, `${route} still needs the bearer`);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});

interface ExampleProject {
  name: string;
  kind: string;
  deployKind: string;
  healthUrl: string | undefined;
}

function exampleProjects(): ExampleProject[] {
  const parsed: unknown = JSON.parse(readFileSync(new URL('../../config/projects.example.json', import.meta.url), 'utf8'));
  if (!Array.isArray(parsed)) throw new Error('config/projects.example.json is not a list');
  return parsed.map((entry: unknown): ExampleProject => {
    if (!isRecord(entry)) throw new Error('a project entry is not an object');
    const { name, kind, deploy, health_url: healthUrl } = entry;
    const deployKind = isRecord(deploy) ? deploy['kind'] : undefined;
    return { name: String(name), kind: typeof kind === 'string' ? kind : 'code', deployKind: String(deployKind), healthUrl: typeof healthUrl === 'string' ? healthUrl : undefined };
  });
}

test('BULLPEN-119: every example project whose deploy needs a live check has an http(s) health_url', () => {
  const projects = exampleProjects();
  assert.ok(projects.length > 0, 'the example lists no projects');
  for (const project of projects) {
    if (project.kind === 'docs' || (project.deployKind !== 'keg' && project.deployKind !== 'push')) continue;
    const protocol = project.healthUrl === undefined ? undefined : new URL(project.healthUrl).protocol;
    assert.ok(protocol === 'https:' || protocol === 'http:', `project ${project.name} deploys through ${project.deployKind} but has no http(s) health_url, so the live check blocks it. Add health_url to its entry in config/projects.example.json (and the real projects file).`);
  }
});
