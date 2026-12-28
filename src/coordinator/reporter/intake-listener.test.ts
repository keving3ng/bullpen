import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { NetworkInterfaceInfo } from 'node:os';
import { test } from 'node:test';
import { loadConfig } from '../../config.js';
import { openDatabase } from '../../store/db.js';
import { findAgentRun, insertAgentRun, listAgentRecordJson, listUnconfirmedAgentRunIds, saveAgentRecords, startAgentRun } from '../../store/agent-runs.js';
import { Redactor } from '../../store/redact.js';
import { createContainerHost } from './intake-listener.js';
import type { ContainerHostDeps } from './intake-listener.js';

const PROJECTS = readFileSync(new URL('../../../test/fixtures/projects.json', import.meta.url), 'utf8');
const ENV = {
  WORKBENCH_URL: 'http://workbench.test', KEG_URL: 'http://keg.test', BAO_ADDR: 'http://bao.test', BAO_ROLE_ID: 'role-id',
  BAO_SECRET_ID_FILE: '/run/secrets/bao-secret-id', TELEGRAM_OWNER_ID: '123', BULLPEN_GIT_NAME: 'Test Committer',
  BULLPEN_GIT_EMAIL: 'committer@example.invalid', BULLPEN_PUBLIC_URL: 'https://bullpen.example.test', BULLPEN_CONTAINER_PROJECTS: 'sample-notes',
};

function deps(patch: Partial<ContainerHostDeps>): ContainerHostDeps {
  return { db: openDatabase(':memory:'), redactor: new Redactor(), port: 0, wanted: true, bind: '127.0.0.1', sources: ['127.0.0.1'], readLauncherToken: async () => 'launcher-token-for-tests', ...patch };
}

async function reachable(patch: Partial<ContainerHostDeps>): Promise<boolean> {
  const host = createContainerHost(deps(patch));
  await host.start();
  const address = host.address();
  assert.ok(address !== null && typeof address === 'object');
  try {
    await fetch(`http://127.0.0.1:${address.port}/agent/claim`, { method: 'POST' });
    return true;
  } catch (error) {
    assert.ok(error instanceof TypeError);
    return false;
  } finally {
    await host.stop();
  }
}

test('BULLPEN-527: the agent listener refuses to start without one bind host and a source allowlist', () => {
  const bind = { BULLPEN_AGENT_BIND: 'bullpen' };
  const sources = { BULLPEN_AGENT_SOURCES: '172.18.0.2,10.1.0.0/24' };
  assert.doesNotThrow(() => loadConfig({ ...ENV, ...bind, ...sources }, PROJECTS));
  const refused = [
    {},
    bind,
    sources,
    { ...sources, BULLPEN_AGENT_BIND: '0.0.0.0' },
    { ...sources, BULLPEN_AGENT_BIND: '::' },
    { ...bind, BULLPEN_AGENT_SOURCES: '0.0.0.0/0' },
    { ...bind, BULLPEN_AGENT_SOURCES: 'caddy' },
    { ...bind, ...sources, BULLPEN_CONTAINER_PROJECTS: 'sample-app' },
  ];
  for (const env of refused) assert.throws(() => loadConfig({ ...ENV, ...env }, PROJECTS), /BULLPEN_(AGENT|CONTAINER)/, JSON.stringify(env));
});

test('BULLPEN-527: only an allowlisted address can talk to the agent listener', async () => {
  assert.equal(await reachable({}), true);
  assert.equal(await reachable({ sources: ['192.0.2.1'] }), false);
});

test('BULLPEN-527: a started run with no exit is told to stop at startup even with containers off', async () => {
  const db = openDatabase(':memory:');
  insertAgentRun(db, 'run-1', '', new Date(0));
  startAgentRun(db, 'run-1', 'hash');
  const host = createContainerHost(deps({ db, wanted: false, port: undefined, bind: undefined, sources: undefined }));
  await host.start();
  assert.equal(findAgentRun(db, 'run-1')?.stopRequested, true);
  assert.equal(host.address(), null);
});

test('BULLPEN-527: old output of finished runs is dropped at startup, and output of unfinished runs is kept', async () => {
  const db = openDatabase(':memory:');
  for (const [id, exited] of [['done', true], ['open', false]] as const) {
    insertAgentRun(db, id, '', new Date(0));
    saveAgentRecords(db, id, { records: [{ seq: 1, json: '{}' }], ackedThrough: 1, exited, receivedAt: new Date(0) });
  }
  await createContainerHost(deps({ db, wanted: false, port: undefined })).start();
  assert.deepEqual([listAgentRecordJson(db, 'done'), listAgentRecordJson(db, 'open')], [[], ['{}']]);
});

test('BULLPEN-527: a bind host that turns out to listen on every address is refused', async () => {
  const host = createContainerHost(deps({ db: openDatabase(':memory:'), bind: '0', sources: ['127.0.0.1'], port: 0, readLauncherToken: async () => 'x'.repeat(20) }));
  await assert.rejects(host.start(), /listens on every address/);
});

test('BULLPEN-527: a run the operator marks ended no longer holds its ticket', async () => {
  const db = openDatabase(':memory:');
  insertAgentRun(db, 'stuck', '', new Date(0));
  startAgentRun(db, 'stuck', 'hash');
  await createContainerHost(deps({ db, wanted: false, port: undefined, bind: undefined, sources: undefined, endedRuns: ['stuck'] })).start();
  assert.deepEqual(listUnconfirmedAgentRunIds(db), []);
});

function addresses(...entries: Array<[string, boolean]>): () => NodeJS.Dict<NetworkInterfaceInfo[]> {
  return () => ({ net: entries.map(([address, internal]) => ({ address, internal, netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', cidr: null })) });
}

test('BULLPEN-656: BULLPEN_AGENT_BIND=auto listens on the one own address inside the allowed sources', async () => {
  const sources = ['127.0.0.0/8', '192.0.2.0/24'];
  assert.equal(await reachable({ bind: 'auto', sources: ['127.0.0.1'], interfaces: addresses(['127.0.0.1', true], ['192.0.2.7', false]) }), true);
  for (const [found, entries] of [['none', addresses(['10.0.0.1', false])], ['192.0.2.7, 192.0.2.8', addresses(['127.0.0.1', true], ['192.0.2.7', false], ['192.0.2.8', false])]] as const) {
    await assert.rejects(createContainerHost(deps({ bind: 'auto', sources, interfaces: entries })).start(), new RegExp(`exactly one address.*found ${found}`), found);
  }
});

test('BULLPEN-659: a bind range picks the own address even when the sources name only the proxy', async () => {
  const sources = ['192.0.2.254/32'];
  assert.equal(await reachable({ bind: '127.0.0.0/8', sources: ['127.0.0.1/32'], interfaces: addresses(['127.0.0.1', true]) }), true);
  await assert.rejects(createContainerHost(deps({ bind: '192.0.2.0/24', sources, interfaces: addresses(['10.0.0.1', false]) })).start(), /inside 192\.0\.2\.0\/24, found none/);
});
