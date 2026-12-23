import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ProjectConfig } from '../config.js';
import type { Notice } from '../messaging/notifier.js';
import { checkPushDeploy, PUSH_HEALTH_INTERVAL_MS, PUSH_HEALTH_TIMEOUT_MS, ROLLBACK_PRIORITY } from './push-health.js';
import type { ProbeOutcome, PushHealthDeps, RollbackTicketInput } from './push-health.js';

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const URL_OK = 'https://kgeng.dev';

function project(overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
    name: 'kgeng.dev',
    kind: 'code', workbenchProject: 'site',
    repo: 'https://github.com/keving3ng/kgeng.dev.git',
    testCommand: ['npm', 'test'],
    deploy: { kind: 'push' },
    healthUrl: URL_OK,
    ...overrides,
  };
}

interface Harness {
  deps: PushHealthDeps;
  tickets: RollbackTicketInput[];
  notices: Notice[];
  probes: string[];
  sleeps: number[];
  errors: string[];
}

/** A fake clock that advances by each sleep; probes answer from `outcomes`, repeating the last one. */
function harness(outcomes: ProbeOutcome[]): Harness {
  let clock = 0;
  const h: Harness = { tickets: [], notices: [], probes: [], sleeps: [], errors: [], deps: undefined as unknown as PushHealthDeps };
  h.deps = {
    probe: async (url) => {
      h.probes.push(url);
      const outcome = outcomes[Math.min(h.probes.length - 1, outcomes.length - 1)];
      if (outcome === undefined) throw new Error('no outcome');
      return outcome;
    },
    sleep: async (ms) => {
      h.sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    fileTicket: async (input) => {
      h.tickets.push(input);
      return 'SITE-77';
    },
    notify: async (notice) => {
      h.notices.push(notice);
    },
    logError: (stage, message) => h.errors.push(`${stage}: ${message}`),
  };
  return h;
}

const OK: ProbeOutcome = { healthy: true, detail: 'HTTP 200' };
const DOWN: ProbeOutcome = { healthy: false, detail: 'HTTP 502' };

test('LEON-LOG-6: unhealthy push deploy files one rollback ticket and one notice that names it, so the log shows an agent owns it', async () => {
  const h = harness([OK, DOWN, DOWN, DOWN]);
  const result = await checkPushDeploy(project(), COMMIT, h.deps);
  assert.equal(result, 'unhealthy');
  assert.equal(h.tickets.length, 1);
  assert.equal(h.tickets[0]?.title, 'Rollback needed: kgeng.dev 0123456');
  assert.equal(h.tickets[0]?.priority, ROLLBACK_PRIORITY);
  assert.equal(h.tickets[0]?.projectId, 'site');
  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0]?.kind, 'exception');
  assert.match(h.notices[0]?.text ?? '', /SITE-77/);
  assert.match(h.notices[0]?.text ?? '', /Nothing was reverted/);
  assert.deepEqual(h.notices[0]?.tickets, [{ id: 'SITE-77' }]);
  assert.equal(h.probes.length, 4);
  assert.ok(h.sleeps.every((ms) => ms === PUSH_HEALTH_INTERVAL_MS));
});

test('skipped without health_url', async () => {
  const h = harness([DOWN]);
  const withoutUrl = project();
  delete withoutUrl.healthUrl;
  assert.equal(await checkPushDeploy(withoutUrl, COMMIT, h.deps), 'skipped');
  assert.equal(await checkPushDeploy(project({ deploy: { kind: 'none' } }), COMMIT, h.deps), 'skipped');
  assert.equal(h.probes.length, 0);
  assert.equal(h.tickets.length, 0);
});

test('a healthy push deploy is watched for 15 minutes and files nothing', async () => {
  const h = harness([OK, DOWN, OK]);
  assert.equal(await checkPushDeploy(project(), COMMIT, h.deps), 'healthy');
  assert.equal(h.probes.length, PUSH_HEALTH_TIMEOUT_MS / PUSH_HEALTH_INTERVAL_MS);
  assert.equal(h.tickets.length, 0);
  assert.equal(h.notices.length, 0);
});

test('a probe that throws counts as a failure, and a failed filing still sends the notice', async () => {
  const h = harness([OK]);
  h.deps.probe = async () => {
    throw new Error('ECONNREFUSED');
  };
  h.deps.fileTicket = async () => {
    throw new Error('workbench down');
  };
  assert.equal(await checkPushDeploy(project(), COMMIT, h.deps), 'unhealthy');
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0]?.text ?? '', /ECONNREFUSED/);
  assert.match(h.notices[0]?.text ?? '', /Filing the rollback ticket failed/);
  assert.equal(h.notices[0]?.tickets, undefined);
  assert.deepEqual(h.errors, ['push_health_ticket: workbench down']);
});

test('a watch stopped by shutdown files nothing, and commit-less deploys get distinct ticket keys', async () => {
  const stopping = harness([DOWN]);
  let stop = false;
  stopping.deps.stopped = () => stop;
  stopping.deps.probe = async () => {
    stop = true;
    return DOWN;
  };
  assert.equal(await checkPushDeploy(project(), COMMIT, stopping.deps), 'skipped');
  assert.equal(stopping.tickets.length + stopping.notices.length, 0);
  const first = harness([DOWN]);
  await checkPushDeploy(project(), undefined, first.deps);
  const second = harness([DOWN]);
  second.deps.now = ((base) => () => base() + 1_000_000)(second.deps.now);
  await checkPushDeploy(project(), undefined, second.deps);
  assert.equal(first.tickets[0]?.title, 'Rollback needed: kgeng.dev unknown');
  assert.notEqual(first.tickets[0]?.idempotencyKey, second.tickets[0]?.idempotencyKey);
});

test('a failure confirmed as shutdown begins is still filed and noticed', async () => {
  const h = harness([DOWN]);
  let probes = 0;
  h.deps.probe = async () => {
    probes += 1;
    return DOWN;
  };
  h.deps.stopped = () => probes >= 3;
  assert.equal(await checkPushDeploy(project(), COMMIT, h.deps), 'unhealthy');
  assert.equal(h.tickets.length, 1);
  assert.equal(h.notices.length, 1);
});
