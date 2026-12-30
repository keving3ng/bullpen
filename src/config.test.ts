import assert from 'node:assert/strict';
import { screenshotDepsWhen } from './coordinator/live-screenshot.js';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ConfigError, deliveryModeOf, deniedPathsOf, gitIdentityOf, guardedRunRefusal, hasGuardedPush, dispatchPriorityOf, githubTokenSecretOf, healthServiceKey, loadConfig, LOW_URGENCY_PRIORITY, ticketPrefixOf } from './config.js';
import { ProjectsFileError, projectsFilePath, readProjectsFile } from './projects-file.js';
import { isWorkbenchProject, isProtectedProject, PROTECTED_PROJECTS, PROTECTED_WORKBENCH_PROJECTS } from './dispatch-authority.js';
import { decide } from './usage/pacer.js';
import type { WindowReading } from './usage/readings.js';

const PROJECTS_JSON = readFileSync(new URL('../test/fixtures/projects.json', import.meta.url), 'utf8');

const FULL_ENV: NodeJS.ProcessEnv = {
  WORKBENCH_URL: 'http://workbench.test',
  KEG_URL: 'http://keg.test',
  BAO_ADDR: 'http://bao.test',
  BAO_ROLE_ID: 'role-id',
  BAO_SECRET_ID_FILE: '/run/secrets/bao-secret-id',
  TELEGRAM_OWNER_ID: '123',
  BULLPEN_GIT_NAME: 'Test Committer',
  BULLPEN_GIT_EMAIL: 'committer@example.invalid',
  BULLPEN_PUBLIC_URL: 'https://bullpen.example.test',
};

test('loads a full env', () => {
  const config = loadConfig(FULL_ENV, PROJECTS_JSON);
  assert.equal(config.dataDir, '/data');
  assert.equal(config.telegramOwnerId, 123);
  assert.deepEqual(config.projects[0]?.deploy, { kind: 'keg', kegService: 'sample-app', deployCommand: ['npm', 'run', 'deploy'] });
  assert.equal(config.projects[0]?.workbenchProject, 'sample');
  assert.deepEqual(config.projects[0]?.testCommand, ['npm', 'run', 'build']);
  assert.deepEqual(config.gitIdentity, { name: 'Test Committer', email: 'committer@example.invalid' });
});

test('overall ceiling: the daytime and sprint run ceilings both default to three and an env value still overrides them', () => {
  assert.equal(loadConfig(FULL_ENV, PROJECTS_JSON).runLimits.daytime, 3);
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_DAYTIME_MAX_RUNS: '1' }, PROJECTS_JSON).runLimits.daytime, 1);
  assert.equal(loadConfig(FULL_ENV, PROJECTS_JSON).runLimits.sprint, 3);
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_SPRINT_MAX_RUNS: '5' }, PROJECTS_JSON).runLimits.sprint, 5);
});

test('overall ceiling: in a sprint, with the default config, three runs refuse a fourth start', () => {
  const sprintDay = new Date('2026-12-09T17:00:00Z');
  const limits = loadConfig(FULL_ENV, PROJECTS_JSON).runLimits;
  const readings: WindowReading[] = [{ window: 'five_hour', utilization: 0.1, resetsAt: undefined, status: 'allowed', observedAt: sprintDay.toISOString(), source: 'coordinator' }];
  const base = { now: sprintDay, tz: 'America/Toronto', readings, pausedUntil: undefined, predictedCost: 0.1, priority: 2, recentPause: false, limits };
  assert.equal(decide({ ...base, activeRuns: 2 }).allow, true);
  assert.deepEqual(decide({ ...base, activeRuns: 3 }), { allow: false, band: 'daytime', reason: 'concurrency', retryAt: undefined });
});

test('FIX1-NOCAP: BULLPEN_PER_REPO_RUNS is no longer read, so a deployment that still sets it boots with only the overall ceilings', () => {
  for (const perRepo of [undefined, '2', '0']) {
    const env = perRepo === undefined ? FULL_ENV : { ...FULL_ENV, BULLPEN_PER_REPO_RUNS: perRepo };
    assert.deepEqual(loadConfig(env, PROJECTS_JSON).runLimits, { daytime: 3, sprint: 3 }, `BULLPEN_PER_REPO_RUNS=${String(perRepo)}`);
  }
});

test('the projects fixture has valid deploy kinds and matches the protected-project gate (BULLPEN-118, BULLPEN-72, BULLPEN-65, BULLPEN-375)', () => {
  const expected: Record<string, 'keg' | 'push' | 'none'> = {
    'sample-app': 'keg',
    'sample-svc': 'keg',
    bullpen: 'keg',
    'sample-site': 'push',
    'sample-lib': 'none',
    workbench: 'none',
    kegclaude: 'none',
    infra: 'none',
    'sample-notes': 'none',
  };
  const docsProjects = ['kegclaude', 'sample-notes'];
  const projects = loadConfig(FULL_ENV, PROJECTS_JSON).projects;
  assert.deepEqual(projects.map((project) => project.name), Object.keys(expected));
  for (const project of projects) {
    assert.equal(project.deploy.kind, expected[project.name], project.name);
    assert.equal(project.kind, docsProjects.includes(project.name) ? 'docs' : 'code', project.name);
    if (project.kind === 'code') assert.ok(project.testCommand.length > 0, `${project.name} has a test command`);
  }
  assert.deepEqual(projects.filter((project) => project.readingList === true).map((project) => project.name), ['sample-app']);
  const workbench = projects.find((project) => project.name === 'workbench');
  assert.deepEqual(workbench?.deploy, { kind: 'none' });
  assert.deepEqual(projects.filter(isWorkbenchProject).map((project) => project.name), ['workbench']);
  assert.deepEqual(projects.filter(isProtectedProject).map((project) => project.name), [...PROTECTED_PROJECTS]);
  assert.deepEqual(projects.filter(isProtectedProject).map((project) => project.workbenchProject), [...PROTECTED_WORKBENCH_PROJECTS]);
  assert.ok(PROTECTED_PROJECTS.includes('infra') && PROTECTED_WORKBENCH_PROJECTS.includes('infra'));
  assert.equal(isProtectedProject({ name: 'renamed-infra', workbenchProject: 'infra' }), true);
  const bullpen = projects.find((project) => project.name === 'bullpen');
  assert.equal(bullpen?.workbenchProject, 'bullpen');
  assert.deepEqual(bullpen?.deploy, { kind: 'keg', kegService: 'bullpen', deployCommand: ['npm', 'run', 'self-deploy'] });
  assert.equal(bullpen?.healthUrl, 'https://bullpen.example.test/healthz');
});

test('BULLPEN_GIT_NAME and BULLPEN_GIT_EMAIL are required and non-empty', () => {
  const { BULLPEN_GIT_NAME: _name, ...withoutName } = FULL_ENV;
  for (const env of [withoutName, { ...FULL_ENV, BULLPEN_GIT_EMAIL: '' }]) {
    assert.throws(
      () => loadConfig(env, PROJECTS_JSON),
      (error: unknown) => error instanceof ConfigError && /BULLPEN_GIT_(NAME|EMAIL)/.test(error.message),
    );
  }
});

test('reports every missing variable at once', () => {
  assert.throws(
    () => loadConfig({}, PROJECTS_JSON),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      for (const name of ['WORKBENCH_URL', 'BAO_ADDR', 'TELEGRAM_OWNER_ID', 'BULLPEN_GIT_NAME', 'BULLPEN_GIT_EMAIL']) {
        assert.match(error.message, new RegExp(name));
      }
      return true;
    },
  );
});

test('rejects non-numeric TELEGRAM_OWNER_ID', () => {
  assert.throws(
    () => loadConfig({ ...FULL_ENV, TELEGRAM_OWNER_ID: 'kevin' }, PROJECTS_JSON),
    (error: unknown) => error instanceof ConfigError && /TELEGRAM_OWNER_ID/.test(error.message),
  );
});

test('rejects duplicate project names', () => {
  const first = JSON.parse(PROJECTS_JSON)[0];
  assert.throws(
    () => loadConfig(FULL_ENV, JSON.stringify([first, first])),
    (error: unknown) => error instanceof ConfigError && /duplicate/i.test(error.message),
  );
});

const CONFIG_KEYS = [
  'actThenTell', 'allowUnisolated', 'apiCreditKeyId', 'baoAddr', 'baoRoleId', 'baoSecretIdFile', 'blogPrivateTerms', 'blogPublishUrl', 'blogSchedule', 'boardroomUrl', 'canaryMaxAgeDays', 'capture', 'commandMaxMinutes', 'coordMemoryCapMiB', 'coordUser',
  'credentialProbe', 'dataDir', 'decisionQueue', 'depCache', 'depsUser', 'excludedProjects', 'factoryPhase', 'failoverCaps', 'gitIdentity', 'guardedCoordUser', 'healing', 'heartbeatMinutes', 'kegCliRepo', 'kegUrl', 'leonAdvisor', 'liveCheck', 'liveCheckProjects', 'projects', 'prototypeCoordUser', 'publicProjects', 'publicUrl', 'reroute', 'rotationWrites', 'runLimits', 'runtimeSettings', 'screenshotDiffRoutes', 'screenshotUser', 'screenshots', 'selfTrustedCreators', 'setupTiming', 'shadow', 'sttUrl', 'telegramOwnerId', 'ticketPriority', 'trustedProxies', 'trustedStarts', 'tz', 'usageOverride', 'usageTarget',
  'webClientNets', 'workbenchUrl',
];

test('unknown and retired env vars are ignored silently, whatever their value', () => {
  const extra = { BULLPEN_RETIRED_IP: 'not-an-ip', SOME_OTHER_IP: '192.0.2.10', UNRELATED: '' };
  const config = loadConfig({ ...FULL_ENV, ...extra }, PROJECTS_JSON);
  assert.deepEqual(Object.keys(config).sort(), CONFIG_KEYS);
  assert.equal(config.kegUrl, 'http://keg.test');
  assert.equal(config.baoAddr, 'http://bao.test');
});

test('coordinator isolation is off when BULLPEN_COORD_UID/GID are both unset (or empty)', () => {
  assert.equal(loadConfig(FULL_ENV, PROJECTS_JSON).coordUser, undefined);
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_COORD_UID: '', BULLPEN_COORD_GID: '' }, PROJECTS_JSON).coordUser, undefined);
});

test('BULLPEN_COORD_UID/GID parse to the coordinator uid/gid', () => {
  const config = loadConfig({ ...FULL_ENV, BULLPEN_COORD_UID: '1001', BULLPEN_COORD_GID: '1002' }, PROJECTS_JSON);
  assert.deepEqual(config.coordUser, { uid: 1001, gid: 1002 });
});

test('BULLPEN_COORD_UID/GID must be set together', () => {
  for (const env of [{ ...FULL_ENV, BULLPEN_COORD_UID: '1001' }, { ...FULL_ENV, BULLPEN_COORD_GID: '1001' }]) {
    assert.throws(
      () => loadConfig(env, PROJECTS_JSON),
      (error: unknown) => error instanceof ConfigError && /BULLPEN_COORD_UID and BULLPEN_COORD_GID must be set together/.test(error.message),
    );
  }
});

test('BULLPEN_COORD_UID/GID must be integers greater than zero', () => {
  for (const bad of ['0', '-1', '1.5', 'coord', '99999999999999999999']) {
    assert.throws(
      () => loadConfig({ ...FULL_ENV, BULLPEN_COORD_UID: bad, BULLPEN_COORD_GID: '1001' }, PROJECTS_JSON),
      (error: unknown) => error instanceof ConfigError && /BULLPEN_COORD_UID/.test(error.message),
      `accepted ${bad}`,
    );
    assert.throws(
      () => loadConfig({ ...FULL_ENV, BULLPEN_COORD_UID: '1001', BULLPEN_COORD_GID: bad }, PROJECTS_JSON),
      (error: unknown) => error instanceof ConfigError && /BULLPEN_COORD_GID/.test(error.message),
      `accepted ${bad}`,
    );
  }
});

test('BULLPEN-717: the slot uid base needs the coordinator user and may not cover another configured uid', () => {
  const coord = { ...FULL_ENV, BULLPEN_COORD_UID: '1001', BULLPEN_COORD_GID: '1001' };
  assert.equal(loadConfig(coord, PROJECTS_JSON).coordSlotUidBase, undefined);
  assert.equal(loadConfig({ ...coord, BULLPEN_COORD_SLOT_UID_BASE: '1101' }, PROJECTS_JSON).coordSlotUidBase, 1101);
  const refused: [Record<string, string>, RegExp][] = [
    [{ ...FULL_ENV, BULLPEN_COORD_SLOT_UID_BASE: '1101' }, /needs BULLPEN_COORD_UID/],
    [{ ...coord, BULLPEN_COORD_SLOT_UID_BASE: '1000' }, /include the configured uid 1001/],
    [{ ...coord, BULLPEN_COORD_SLOT_UID_BASE: '1101', BULLPEN_JOB_UID: '1116' }, /include the configured uid 1116/],
  ];
  for (const [env, message] of refused) assert.throws(() => loadConfig(env, PROJECTS_JSON), message, JSON.stringify(env['BULLPEN_COORD_SLOT_UID_BASE']));
});

test('BULLPEN_ALLOW_UNISOLATED is true only when set to 1', () => {
  assert.equal(loadConfig(FULL_ENV, PROJECTS_JSON).allowUnisolated, false);
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_ALLOW_UNISOLATED: '1' }, PROJECTS_JSON).allowUnisolated, true);
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_ALLOW_UNISOLATED: 'true' }, PROJECTS_JSON).allowUnisolated, false);
});

test('BULLPEN_KEG_CLI_REPO defaults to the jonas-config repo and must be an https URL', () => {
  assert.equal(loadConfig(FULL_ENV, PROJECTS_JSON).kegCliRepo, 'https://github.com/keving3ng/jonas-config.git');
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_KEG_CLI_REPO: '' }, PROJECTS_JSON).kegCliRepo, 'https://github.com/keving3ng/jonas-config.git');
  const custom = 'https://example.test/jonas-config.git';
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_KEG_CLI_REPO: custom }, PROJECTS_JSON).kegCliRepo, custom);
  for (const bad of ['http://example.test/x.git', 'git@github.com:a/b.git', 'not a url']) {
    assert.throws(() => loadConfig({ ...FULL_ENV, BULLPEN_KEG_CLI_REPO: bad }, PROJECTS_JSON), ConfigError, bad);
  }
});

test('BULLPEN_TZ (default America/Toronto) and BULLPEN_HEARTBEAT_MINUTES (default 30) are validated', () => {
  const defaults = loadConfig(FULL_ENV, PROJECTS_JSON);
  assert.deepEqual([defaults.tz, defaults.heartbeatMinutes], ['America/Toronto', 30]);
  const set = loadConfig({ ...FULL_ENV, BULLPEN_TZ: 'America/Los_Angeles', BULLPEN_HEARTBEAT_MINUTES: '15' }, PROJECTS_JSON);
  assert.deepEqual([set.tz, set.heartbeatMinutes], ['America/Los_Angeles', 15]);
  for (const [key, bad] of [['BULLPEN_TZ', 'Mars/Olympus'], ['BULLPEN_HEARTBEAT_MINUTES', '7']] as const) {
    assert.throws(
      () => loadConfig({ ...FULL_ENV, [key]: bad }, PROJECTS_JSON),
      (error: unknown) => error instanceof ConfigError && error.message.includes(key),
    );
  }
});

test('BULLPEN_ROTATION_WRITES is on by default; only 0 turns it off', () => {
  assert.equal(loadConfig(FULL_ENV, PROJECTS_JSON).rotationWrites, true);
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_ROTATION_WRITES: '' }, PROJECTS_JSON).rotationWrites, true);
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_ROTATION_WRITES: '1' }, PROJECTS_JSON).rotationWrites, true);
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_ROTATION_WRITES: '0' }, PROJECTS_JSON).rotationWrites, false);
});

test('BULLPEN-159: the failover caps default to $100 (API credit) and $25 (OpenRouter); 0 turns a tier off; negative fails', () => {
  assert.deepEqual(loadConfig(FULL_ENV, PROJECTS_JSON).failoverCaps, { apiCreditMonthlyUsd: 100, openrouterMonthlyUsd: 25, apiCreditResetDay: 1, apiCreditReserveUsd: 40, apiCreditGrant: undefined });
  const set = loadConfig({ ...FULL_ENV, BULLPEN_API_CREDIT_MONTHLY_USD: '0', BULLPEN_OPENROUTER_MONTHLY_USD: '12.5', BULLPEN_API_CREDIT_RESET_DAY: '18' }, PROJECTS_JSON);
  assert.deepEqual(set.failoverCaps, { apiCreditMonthlyUsd: 0, openrouterMonthlyUsd: 12.5, apiCreditResetDay: 18, apiCreditReserveUsd: 40, apiCreditGrant: undefined });
  assert.throws(() => loadConfig({ ...FULL_ENV, BULLPEN_OPENROUTER_MONTHLY_USD: '-1' }, PROJECTS_JSON), /BULLPEN_OPENROUTER_MONTHLY_USD/);
  for (const bad of ['0', '29', '31', '1.5', 'x']) assert.throws(() => loadConfig({ ...FULL_ENV, BULLPEN_API_CREDIT_RESET_DAY: bad }, PROJECTS_JSON), /BULLPEN_API_CREDIT_RESET_DAY/, bad);
});

test('BULLPEN_CANARY_MAX_AGE_DAYS defaults to 7 and accepts a positive number', () => {
  assert.equal(loadConfig(FULL_ENV, PROJECTS_JSON).canaryMaxAgeDays, 7);
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_CANARY_MAX_AGE_DAYS: '' }, PROJECTS_JSON).canaryMaxAgeDays, 7);
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_CANARY_MAX_AGE_DAYS: '14' }, PROJECTS_JSON).canaryMaxAgeDays, 14);
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_CANARY_MAX_AGE_DAYS: '0.5' }, PROJECTS_JSON).canaryMaxAgeDays, 0.5);
});

test('an invalid BULLPEN_CANARY_MAX_AGE_DAYS fails config load naming the variable', () => {
  for (const value of ['0', '-3', 'abc', 'Infinity', '7 days']) {
    assert.throws(
      () => loadConfig({ ...FULL_ENV, BULLPEN_CANARY_MAX_AGE_DAYS: value }, PROJECTS_JSON),
      (error: unknown) => error instanceof ConfigError && error.message.includes('BULLPEN_CANARY_MAX_AGE_DAYS') && error.message.includes('positive number'),
      value,
    );
  }
});

test('blog settings are off by default', () => {
  const config = loadConfig(FULL_ENV, PROJECTS_JSON);
  assert.equal(config.blogSchedule, undefined);
  assert.equal(config.blogPublishUrl, undefined);
  assert.deepEqual(config.blogPrivateTerms, []);
  const empty = loadConfig({ ...FULL_ENV, BULLPEN_BLOG_SCHEDULE: '', BULLPEN_BLOG_PUBLISH_URL: '', BULLPEN_BLOG_PRIVATE_TERMS: '' }, PROJECTS_JSON);
  assert.equal(empty.blogSchedule, undefined);
  assert.equal(empty.blogPublishUrl, undefined);
  assert.deepEqual(empty.blogPrivateTerms, []);
});

test('BULLPEN-118: BULLPEN_PUBLIC_URL is required (no default host in the repo) and must be an https origin', () => {
  assert.equal(loadConfig(FULL_ENV, PROJECTS_JSON).publicUrl, 'https://bullpen.example.test');
  const { BULLPEN_PUBLIC_URL: _url, ...withoutUrl } = FULL_ENV;
  for (const env of [withoutUrl, { ...FULL_ENV, BULLPEN_PUBLIC_URL: '' }]) {
    assert.throws(() => loadConfig(env, PROJECTS_JSON), (error: unknown) => error instanceof ConfigError && /BULLPEN_PUBLIC_URL/.test(error.message));
  }
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_PUBLIC_URL: 'https://bullpen.example.test/' }, PROJECTS_JSON).publicUrl, 'https://bullpen.example.test');
  for (const bad of ['http://bullpen.example.test', 'https://bullpen.example.test/ui', 'https://user:pw@bullpen.example.test', 'bullpen.example.test']) {
    assert.throws(() => loadConfig({ ...FULL_ENV, BULLPEN_PUBLIC_URL: bad }, PROJECTS_JSON), ConfigError, bad);
  }
});

test('BULLPEN-89: BULLPEN_WEB_CLIENT_NETS defaults to the home network and Tailscale and must list networks', () => {
  assert.deepEqual(loadConfig(FULL_ENV, PROJECTS_JSON).webClientNets, ['192.168.0.0/24', '100.64.0.0/10', 'fd7a:115c:a1e0::/48']);
  assert.deepEqual(loadConfig(FULL_ENV, PROJECTS_JSON).trustedProxies, []);
  assert.deepEqual(loadConfig({ ...FULL_ENV, BULLPEN_TRUSTED_PROXY: '172.24.0.9' }, PROJECTS_JSON).trustedProxies, ['172.24.0.9']);
  assert.throws(() => loadConfig({ ...FULL_ENV, BULLPEN_TRUSTED_PROXY: '172.24.0.0/16' }, PROJECTS_JSON), ConfigError);
  assert.deepEqual(loadConfig({ ...FULL_ENV, BULLPEN_WEB_CLIENT_NETS: ' 10.0.0.0/8, fd00::/8 ' }, PROJECTS_JSON).webClientNets, ['10.0.0.0/8', 'fd00::/8']);
  for (const bad of ['10.0.0.0', '10.0.0.0/33', 'home/24', ',', '10.0.0.0/8,nope/1', '10.0.0.0/8/junk']) {
    assert.throws(() => loadConfig({ ...FULL_ENV, BULLPEN_WEB_CLIENT_NETS: bad }, PROJECTS_JSON), ConfigError, bad);
  }
});

test('BULLPEN_BLOG_SCHEDULE is validated with the schedule grammar', () => {
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_BLOG_SCHEDULE: 'days sun 10:00' }, PROJECTS_JSON).blogSchedule, 'days sun 10:00');
  assert.throws(() => loadConfig({ ...FULL_ENV, BULLPEN_BLOG_SCHEDULE: 'weekly sunday' }, PROJECTS_JSON), (error: unknown) =>
    error instanceof ConfigError && /BULLPEN_BLOG_SCHEDULE/.test(error.message));
});

test('BULLPEN-639: BULLPEN_BOARDROOM_URL is optional and must be an http or https URL', () => {
  assert.equal(loadConfig(FULL_ENV, PROJECTS_JSON).boardroomUrl, undefined);
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_BOARDROOM_URL: 'http://boardroom:8000' }, PROJECTS_JSON).boardroomUrl, 'http://boardroom:8000');
  for (const bad of ['boardroom', 'file:///etc/passwd']) assert.throws(() => loadConfig({ ...FULL_ENV, BULLPEN_BOARDROOM_URL: bad }, PROJECTS_JSON), ConfigError, bad);
});

test('BULLPEN_BLOG_PUBLISH_URL must be an https origin', () => {
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_BLOG_PUBLISH_URL: 'https://kgeng.dev' }, PROJECTS_JSON).blogPublishUrl, 'https://kgeng.dev');
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_BLOG_PUBLISH_URL: 'https://kgeng.dev/' }, PROJECTS_JSON).blogPublishUrl, 'https://kgeng.dev');
  for (const bad of ['http://kgeng.dev', 'https://kgeng.dev/api', 'https://user:pw@kgeng.dev', 'https://kgeng.dev/?x=1', 'kgeng.dev']) {
    assert.throws(() => loadConfig({ ...FULL_ENV, BULLPEN_BLOG_PUBLISH_URL: bad }, PROJECTS_JSON), ConfigError, bad);
  }
});

test('comma-separated lists are trimmed, empty entries ignored, and empty when unset', () => {
  const lists = { BULLPEN_BLOG_PRIVATE_TERMS: 'blogPrivateTerms', BULLPEN_SELF_TRUSTED_CREATORS: 'selfTrustedCreators', BULLPEN_PUBLIC_PROJECTS: 'publicProjects', BULLPEN_EXCLUDED_PROJECTS: 'excludedProjects' } as const;
  for (const [key, field] of Object.entries(lists)) {
    assert.deepEqual(loadConfig(FULL_ENV, PROJECTS_JSON)[field], [], key);
    assert.deepEqual(loadConfig({ ...FULL_ENV, [key]: ' Acme Corp , ,sample-app,, ' }, PROJECTS_JSON)[field], ['Acme Corp', 'sample-app'], key);
  }
});

const BASE_PROJECT = { name: 'p', workbench_project: 'wb', repo: 'https://example.invalid/p.git', test_command: ['npm', 'test'] };

function projectsFor(entries: unknown[]): string {
  return JSON.stringify(entries);
}

test('parses keg, push and none', () => {
  const json = projectsFor([
    { ...BASE_PROJECT, name: 'a', deploy: { kind: 'keg', keg_service: 'a-svc', command: ['npm', 'run', 'deploy'] }, health_url: 'https://a.example/' },
    { ...BASE_PROJECT, name: 'b', deploy: { kind: 'push' }, health_url: 'https://b.example/' },
    { ...BASE_PROJECT, name: 'c', deploy: { kind: 'none' } },
  ]);
  const projects = loadConfig(FULL_ENV, json).projects;
  assert.deepEqual(projects[0]?.deploy, { kind: 'keg', kegService: 'a-svc', deployCommand: ['npm', 'run', 'deploy'] });
  assert.deepEqual(projects[1]?.deploy, { kind: 'push' });
  assert.deepEqual(projects[2]?.deploy, { kind: 'none' });
  assert.deepEqual(projects.map(healthServiceKey), ['a-svc', 'push:b', undefined]);
});

test('keg requires keg_service and command', () => {
  for (const deploy of [{ kind: 'keg' }, { kind: 'keg', keg_service: 'x' }, { kind: 'keg', command: ['d'] }, { kind: 'keg', keg_service: 'x', command: [] }]) {
    assert.throws(() => loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy }])), ConfigError, JSON.stringify(deploy));
  }
  assert.throws(() => loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'other' } }])), ConfigError);
});

test('rejects the legacy flat form', () => {
  const legacy = { ...BASE_PROJECT, keg_service: 'x', deploy_command: ['d'], health_url: 'https://x.example/' };
  assert.throws(
    () => loadConfig(FULL_ENV, projectsFor([legacy])),
    (error: unknown) => error instanceof ConfigError && /flat form/.test(error.message) && /"deploy"/.test(error.message),
  );
});

test('health_url is optional', () => {
  const project = loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'push' } }])).projects[0];
  assert.equal(project?.healthUrl, undefined);
  assert.throws(() => loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'push' }, health_url: '' }])), ConfigError);
});

test('ticket_prefix is optional, upper-cased, and defaults to the upper-cased workbench_project (BULLPEN-51)', () => {
  const plain = loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'none' } }])).projects[0];
  assert.equal(plain?.ticketPrefix, undefined);
  assert.equal(plain === undefined ? '' : ticketPrefixOf(plain), BASE_PROJECT.workbench_project.toUpperCase());
  const set = loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'none' }, ticket_prefix: 'overPour' }])).projects[0];
  assert.equal(set === undefined ? '' : ticketPrefixOf(set), 'OVERPOUR');
  for (const bad of ['', 'POUR-', '1POUR', 'po ur']) {
    assert.throws(() => loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'none' }, ticket_prefix: bad }])), ConfigError, bad);
  }
});

test('deploy variants reject unknown keys', () => {
  const deploy = { kind: 'keg', keg_service: 'x', comand: ['d'], command: ['d'] };
  assert.throws(() => loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy }])), ConfigError);
  assert.throws(() => loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'push', command: ['d'] } }])), ConfigError);
});

test('BULLPEN_PUBLIC_PROJECTS=all means every project in projects.json, in any case', () => {
  for (const value of ['all', ' ALL ']) {
    const config = loadConfig({ ...FULL_ENV, BULLPEN_PUBLIC_PROJECTS: value }, PROJECTS_JSON);
    assert.deepEqual(config.publicProjects, config.projects.map((project) => project.name));
  }
  const listed = loadConfig({ ...FULL_ENV, BULLPEN_PUBLIC_PROJECTS: 'sample-app,all' }, PROJECTS_JSON);
  assert.deepEqual(listed.publicProjects, ['sample-app', 'all']);
});

test('kind defaults to code; a docs project must not deploy and may leave out test_command', () => {
  const load = (entry: Record<string, unknown>) => loadConfig(FULL_ENV, JSON.stringify([entry]));
  const code = load({ ...BASE_PROJECT, deploy: { kind: 'none' } }).projects[0];
  assert.equal(code?.kind, 'code');
  const docs = load({ name: 'notes', kind: 'docs', workbench_project: 'n', repo: 'https://example.invalid/n.git', deploy: { kind: 'none' } }).projects[0];
  assert.equal(docs?.kind, 'docs');
  assert.deepEqual(docs?.testCommand, []);
  const gated = load({ ...BASE_PROJECT, kind: 'docs', deploy: { kind: 'none' } }).projects[0];
  assert.deepEqual(gated?.testCommand, ['npm', 'test'], 'a docs project keeps a gate it configures');
  assert.throws(() => load({ ...BASE_PROJECT, kind: 'docs', deploy: { kind: 'push' } }), /deploy\.kind: a docs project never deploys/);
  assert.throws(() => load({ ...BASE_PROJECT, kind: 'docs', deploy: { kind: 'keg', keg_service: 's', command: ['d'] } }), /a docs project never deploys/);
  const { test_command: _omitted, ...noTests } = BASE_PROJECT;
  assert.throws(() => load({ ...noTests, deploy: { kind: 'none' } }), /test_command: required for a code project/, 'test_command is required for a code project');
  assert.throws(() => load({ ...BASE_PROJECT, kind: 'prose', deploy: { kind: 'none' } }), /kind/);
});

test('dispatchPriorityOf: docs tickets are never above P3; code keeps its own', () => {
  assert.equal(LOW_URGENCY_PRIORITY, 3);
  for (const priority of [0, 1, 2, 3]) {
    assert.equal(dispatchPriorityOf({ kind: 'docs' }, priority), 3);
    assert.equal(dispatchPriorityOf({ kind: 'code' }, priority), priority);
  }
});

test('delivery is optional (push); "pr" is accepted for code projects deployed by push, none or keg; unknown modes are rejected (BULLPEN-61)', () => {
  const plain = loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'push' } }])).projects[0];
  assert.equal(plain?.deliveryMode, undefined);
  assert.equal(plain === undefined ? '' : deliveryModeOf(plain), 'push');
  for (const deploy of [{ kind: 'push' }, { kind: 'none' }]) {
    const pr = loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy, delivery: { mode: 'pr' }, github_token_secret: 'github-token-infra' }])).projects[0];
    assert.equal(pr === undefined ? '' : deliveryModeOf(pr), 'pr');
  }
  const push = loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'none' }, delivery: { mode: 'push' } }])).projects[0];
  assert.equal(push === undefined ? '' : deliveryModeOf(push), 'push');
  for (const delivery of [{ mode: 'merge' }, { mode: 'PR' }, { mode: '' }, {}, { mode: 'pr', extra: 1 }, 'pr']) {
    assert.throws(() => loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'none' }, delivery }])), ConfigError, JSON.stringify(delivery));
  }
  const keg = { kind: 'keg', keg_service: 'p', command: ['npm', 'run', 'deploy'] };
  assert.equal(loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: keg, delivery: { mode: 'pr' }, github_token_secret: 'github-token-infra' }])).projects[0]?.deliveryMode, 'pr', 'BULLPEN-620: a merge is deployed by Bullpen');
  for (const service of ['bullpen', 'workbench', 'keg-config']) {
    assert.throws(() => loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { ...keg, keg_service: service }, delivery: { mode: 'pr' }, github_token_secret: 'github-token-infra' }])), /PR mode is not supported for the Keg services/, service);
  }
  assert.throws(() => loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'none' }, delivery: { mode: 'pr' } }])), /PR mode needs the project's own GitHub token/);
  const { test_command: _unused, ...docs } = BASE_PROJECT;
  assert.throws(() => loadConfig(FULL_ENV, projectsFor([{ ...docs, kind: 'docs', deploy: { kind: 'none' }, delivery: { mode: 'pr' } }])), /docs project pushes main only/);
});

test('github_token_secret is optional and must name a github-token-<name> secret (BULLPEN-61)', () => {
  const plain = loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'none' } }])).projects[0];
  assert.equal(plain === undefined ? '' : githubTokenSecretOf(plain), 'github-token');
  const own = loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'none' }, github_token_secret: 'github-token-infra' }])).projects[0];
  assert.equal(own === undefined ? '' : githubTokenSecretOf(own), 'github-token-infra');
  for (const bad of ['', 'github-token', 'keg-minter-token', 'claude-oauth-token', 'github-token-', 'github-token-../x', 'github-token-Infra']) {
    assert.throws(() => loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'none' }, github_token_secret: bad }])), ConfigError, bad);
  }
});

test('jonas-config is not in projects.json, and no real project uses PR mode or its own token yet (BULLPEN-61)', () => {
  const projects = loadConfig(FULL_ENV, PROJECTS_JSON).projects;
  assert.ok(!projects.some((project) => project.name === 'jonas-config' || project.repo.includes('jonas-config')));
  for (const project of projects) {
    assert.equal(deliveryModeOf(project), 'push', project.name);
    assert.equal(project.githubTokenSecret, undefined, project.name);
  }
});

test('no two projects may share a github_token_secret (BULLPEN-61)', () => {
  const json = projectsFor([
    { ...BASE_PROJECT, deploy: { kind: 'none' }, github_token_secret: 'github-token-infra' },
    { ...BASE_PROJECT, name: 'q', deploy: { kind: 'none' }, github_token_secret: 'github-token-infra' },
  ]);
  assert.throws(() => loadConfig(FULL_ENV, json), /github_token_secret used by more than one project: github-token-infra/);
});

test('denied_paths is optional; set, it is kept and turns on Bullpen\'s checked push (BULLPEN-62)', () => {
  const plain = loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'push' } }])).projects[0];
  assert.ok(plain !== undefined);
  assert.equal(plain.deniedPaths, undefined);
  assert.deepEqual(deniedPathsOf(plain), []);
  assert.equal(hasGuardedPush(plain), false);
  const empty = loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'push' }, denied_paths: [] }])).projects[0];
  assert.equal(empty === undefined ? true : hasGuardedPush(empty), false, 'an empty list changes nothing');
  const list = ['services/vaultctl/**', 'scripts/vaultctl-*', '**/*setup*.sh', '.github/**', 'CLAUDE.md', '**/CLAUDE.md'];
  for (const delivery of [{}, { delivery: { mode: 'pr' }, github_token_secret: 'github-token-infra' }]) {
    const guarded = loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'none' }, denied_paths: list, ...delivery }])).projects[0];
    assert.ok(guarded !== undefined);
    assert.deepEqual(deniedPathsOf(guarded), list);
    assert.equal(hasGuardedPush(guarded), true);
  }
});

test('denied_paths: bad patterns, Keg deploys and docs projects are refused (BULLPEN-62)', () => {
  for (const bad of ['', '/abs', 'dir/', 'a**', 'a/../b', 7]) {
    assert.throws(() => loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'push' }, denied_paths: [bad] }])), /denied_paths/, String(bad));
  }
  const keg = { kind: 'keg', keg_service: 'p', command: ['deploy'] };
  assert.throws(() => loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: keg, denied_paths: ['x'] }])), /Keg project deploys its push during the run/);
  assert.doesNotThrow(() => loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: keg, denied_paths: [] }])));
  assert.throws(() => loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, kind: 'docs', deploy: { kind: 'none' }, denied_paths: ['x'] }])), /docs project is already limited/);
});

test('BULLPEN-375: author is optional; set, it is the project\'s commit identity, unset it falls back to the global one', () => {
  const plain = loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'none' } }]));
  const plainProject = plain.projects[0];
  assert.ok(plainProject !== undefined);
  assert.equal(plainProject.author, undefined);
  assert.deepEqual(gitIdentityOf(plainProject, plain.gitIdentity), { name: 'Test Committer', email: 'committer@example.invalid' });
  const author = { name: 'Jem Author', email: 'jem@example.invalid' };
  const own = loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'none' }, author }]));
  const ownProject = own.projects[0];
  assert.ok(ownProject !== undefined);
  assert.deepEqual(ownProject.author, author);
  assert.deepEqual(gitIdentityOf(ownProject, own.gitIdentity), author);
});

test('BULLPEN-375: an invalid author refuses to start', () => {
  const cases: Array<[unknown, string]> = [
    [{ name: 'Jem' }, 'email missing'],
    [{ email: 'jem@example.invalid' }, 'name missing'],
    [{ name: '', email: 'jem@example.invalid' }, 'empty name'],
    [{ name: 'Jem', email: '' }, 'empty email'],
    [{ name: 'Jem', email: 'not-an-email' }, 'email without @'],
    [{ name: 'Jem', email: 'jem@exa mple.invalid' }, 'space in email'],
    [{ name: 'Jem', email: '<jem@example.invalid>' }, 'angle brackets in email'],
    [{ name: 'Jem\nGIT_DIR=/x', email: 'jem@example.invalid' }, 'newline in name'],
    [{ name: 'Jem <evil@example.invalid>', email: 'jem@example.invalid' }, 'angle brackets in name'],
    [{ name: 'Jem', email: 'jem@example.invalid', signing_key: 'x' }, 'unknown key'],
    ['Jem <jem@example.invalid>', 'a string instead of an object'],
  ];
  for (const [author, label] of cases) {
    assert.throws(() => loadConfig(FULL_ENV, projectsFor([{ ...BASE_PROJECT, deploy: { kind: 'none' }, author }])), /projects\.json 0\.author/, label);
  }
});

const COORD_ENV = { ...FULL_ENV, BULLPEN_COORD_UID: '1001', BULLPEN_COORD_GID: '1001' };

test('BULLPEN_GUARDED_COORD_UID/GID parse to the guarded uid/gid; unset (or empty) leaves it undefined', () => {
  assert.deepEqual(loadConfig({ ...COORD_ENV, BULLPEN_GUARDED_COORD_UID: '1002', BULLPEN_GUARDED_COORD_GID: '1002' }, PROJECTS_JSON).guardedCoordUser, { uid: 1002, gid: 1002 });
  assert.equal(loadConfig(COORD_ENV, PROJECTS_JSON).guardedCoordUser, undefined);
  assert.equal(loadConfig({ ...COORD_ENV, BULLPEN_GUARDED_COORD_UID: '', BULLPEN_GUARDED_COORD_GID: '' }, PROJECTS_JSON).guardedCoordUser, undefined);
});

test('BULLPEN_GUARDED_COORD_UID/GID: set together, never root, never sharing the coord uid or gid, and only with isolation on', () => {
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ ...COORD_ENV, BULLPEN_GUARDED_COORD_UID: '1002' }, /BULLPEN_GUARDED_COORD_UID and BULLPEN_GUARDED_COORD_GID must be set together/],
    [{ ...COORD_ENV, BULLPEN_GUARDED_COORD_UID: '0', BULLPEN_GUARDED_COORD_GID: '1002' }, /BULLPEN_GUARDED_COORD_UID/],
    [{ ...COORD_ENV, BULLPEN_GUARDED_COORD_UID: '1001', BULLPEN_GUARDED_COORD_GID: '1002' }, /must differ from BULLPEN_COORD_UID\/GID/],
    [{ ...COORD_ENV, BULLPEN_GUARDED_COORD_UID: '1002', BULLPEN_GUARDED_COORD_GID: '1001' }, /must differ from BULLPEN_COORD_UID\/GID/],
    [{ ...FULL_ENV, BULLPEN_GUARDED_COORD_UID: '1002', BULLPEN_GUARDED_COORD_GID: '1002' }, /need BULLPEN_COORD_UID\/GID/],
  ];
  for (const [env, message] of cases) {
    assert.throws(() => loadConfig(env, PROJECTS_JSON), (error: unknown) => error instanceof ConfigError && message.test(error.message), JSON.stringify(env));
  }
});

test('BULLPEN-90 (directive #27), BULLPEN-94: the browser and dependency-build users are never root and share no id with a coordinator', () => {
  const users = { ...COORD_ENV, BULLPEN_GUARDED_COORD_UID: '1002', BULLPEN_GUARDED_COORD_GID: '1002', BULLPEN_PROTOTYPE_COORD_UID: '1003', BULLPEN_PROTOTYPE_COORD_GID: '1003' };
  assert.deepEqual(loadConfig({ ...users, BULLPEN_SCREENSHOT_UID: '1004', BULLPEN_SCREENSHOT_GID: '1004' }, PROJECTS_JSON).screenshotUser, { uid: 1004, gid: 1004 });
  assert.equal(loadConfig(users, PROJECTS_JSON).screenshotUser, undefined);
  assert.deepEqual(loadConfig({ ...users, BULLPEN_DEPS_UID: '1005', BULLPEN_DEPS_GID: '1005' }, PROJECTS_JSON).depsUser, { uid: 1005, gid: 1005 });
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ ...users, BULLPEN_SCREENSHOT_UID: '1004' }, /BULLPEN_SCREENSHOT_UID and BULLPEN_SCREENSHOT_GID must be set together/],
    [{ ...users, BULLPEN_SCREENSHOT_UID: '0', BULLPEN_SCREENSHOT_GID: '1004' }, /BULLPEN_SCREENSHOT_UID/],
    [{ ...users, BULLPEN_SCREENSHOT_UID: '1001', BULLPEN_SCREENSHOT_GID: '1004' }, /BULLPEN_SCREENSHOT_UID\/GID must differ/],
    [{ ...users, BULLPEN_SCREENSHOT_UID: '1004', BULLPEN_SCREENSHOT_GID: '1002' }, /BULLPEN_SCREENSHOT_UID\/GID must differ/],
    [{ ...users, BULLPEN_SCREENSHOT_UID: '1003', BULLPEN_SCREENSHOT_GID: '1004' }, /BULLPEN_SCREENSHOT_UID\/GID must differ/],
    [{ ...users, BULLPEN_DEPS_UID: '0', BULLPEN_DEPS_GID: '1005' }, /BULLPEN_DEPS_UID/],
    [{ ...users, BULLPEN_RELEASE_TEST_UID: '1001', BULLPEN_RELEASE_TEST_GID: '1009' }, /BULLPEN_RELEASE_TEST_UID\/GID must differ/],
    [{ ...users, BULLPEN_DEPS_UID: '1005', BULLPEN_DEPS_GID: '1001' }, /BULLPEN_DEPS_UID\/GID must differ/],
    [{ ...users, BULLPEN_SCREENSHOT_UID: '1004', BULLPEN_SCREENSHOT_GID: '1004', BULLPEN_DEPS_UID: '1004', BULLPEN_DEPS_GID: '1005' }, /BULLPEN_DEPS_UID\/GID must differ/],
  ];
  for (const [env, message] of cases) {
    assert.throws(() => loadConfig(env, PROJECTS_JSON), (error: unknown) => error instanceof ConfigError && message.test(error.message), JSON.stringify(env));
  }
});

test('release fix: screenshots are off unless BULLPEN_SCREENSHOTS=on, and then the live check gets no browser at all', () => {
  const cases: Array<[Record<string, string>, boolean]> = [[{}, false], [{ BULLPEN_SCREENSHOTS: '1' }, false], [{ BULLPEN_SCREENSHOTS: 'on' }, true]];
  for (const [env, expected] of cases) {
    const { screenshots } = loadConfig({ ...COORD_ENV, ...env }, PROJECTS_JSON);
    assert.equal(screenshots, expected, JSON.stringify(env));
    const wired = screenshotDepsWhen(screenshots, { screenshot: async () => ({ png: new Uint8Array(), dom: '' }), sendScreenshots: async () => undefined });
    assert.deepEqual(Object.keys(wired), expected ? ['screenshot', 'sendScreenshots'] : [], JSON.stringify(env));
  }
});

test('release fix: the live check is off unless BULLPEN_LIVE_CHECK is exactly on', () => {
  const cases: Array<[Record<string, string>, boolean]> = [[{}, false], [{ BULLPEN_LIVE_CHECK: 'true' }, false], [{ BULLPEN_LIVE_CHECK: 'ON' }, false], [{ BULLPEN_LIVE_CHECK: 'on' }, true]];
  for (const [env, expected] of cases) assert.equal(loadConfig({ ...COORD_ENV, ...env }, PROJECTS_JSON).liveCheck, expected, JSON.stringify(env));
});

test('guardedRunRefusal: a denied_paths project is refused without both users; other projects never are', () => {
  const guarded = { deniedPaths: ['.github/**'] };
  const plain = {};
  const both = { coordUser: { uid: 1001, gid: 1001 }, guardedCoordUser: { uid: 1002, gid: 1002 } };
  assert.equal(guardedRunRefusal(both, guarded), undefined);
  assert.match(guardedRunRefusal({ ...both, guardedCoordUser: undefined }, guarded) ?? '', /BULLPEN_GUARDED_COORD_UID\/GID/);
  assert.match(guardedRunRefusal({ coordUser: undefined, guardedCoordUser: undefined }, guarded) ?? '', /not configured/);
  assert.equal(guardedRunRefusal({ coordUser: undefined, guardedCoordUser: undefined }, plain), undefined);
});

test('BULLPEN-70: command limits default to 45 min and the container-derived memory cap', () => {
  const config = loadConfig(FULL_ENV, PROJECTS_JSON);
  assert.equal(config.commandMaxMinutes, 45);
  assert.equal(config.coordMemoryCapMiB, undefined);
  const set = loadConfig({ ...FULL_ENV, BULLPEN_COMMAND_MAX_MINUTES: '25', BULLPEN_COORD_MEMORY_MB: '1536' }, PROJECTS_JSON);
  assert.equal(set.commandMaxMinutes, 25);
  assert.equal(set.coordMemoryCapMiB, 1536);
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_COMMAND_MAX_MINUTES: '', BULLPEN_COORD_MEMORY_MB: '' }, PROJECTS_JSON).commandMaxMinutes, 45);
  for (const bad of [{ BULLPEN_COMMAND_MAX_MINUTES: '0' }, { BULLPEN_COMMAND_MAX_MINUTES: '121' }, { BULLPEN_COMMAND_MAX_MINUTES: '1.5' }, { BULLPEN_COORD_MEMORY_MB: '511' }, { BULLPEN_COORD_MEMORY_MB: 'lots' }]) {
    assert.throws(() => loadConfig({ ...FULL_ENV, ...bad }, PROJECTS_JSON), ConfigError);
  }
});

test('BULLPEN-73: healing is on by default; BULLPEN_HEALING=off, BULLPEN_HEALING_DISABLE and BULLPEN_HEALING_EXIT_ON_STALL are read', () => {
  assert.deepEqual(loadConfig(FULL_ENV, PROJECTS_JSON).healing, { enabled: true, disabled: [], exitOnLoopStall: false });
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_HEALING: 'off' }, PROJECTS_JSON).healing?.enabled, false);
  assert.equal(loadConfig({ ...FULL_ENV, BULLPEN_HEALING: '' }, PROJECTS_JSON).healing?.enabled, true);
  const tuned = loadConfig({ ...FULL_ENV, BULLPEN_HEALING_DISABLE: 'stalled_run, disk', BULLPEN_HEALING_EXIT_ON_STALL: '1' }, PROJECTS_JSON).healing;
  assert.deepEqual(tuned, { enabled: true, disabled: ['stalled_run', 'disk'], exitOnLoopStall: true });
  assert.throws(() => loadConfig({ ...FULL_ENV, BULLPEN_HEALING_DISABLE: 'memory,stall' }, PROJECTS_JSON), (error: unknown) => error instanceof ConfigError && /BULLPEN_HEALING_DISABLE/.test(error.message));
  assert.throws(() => loadConfig({ ...FULL_ENV, BULLPEN_HEALING: 'maybe' }, PROJECTS_JSON), (error: unknown) => error instanceof ConfigError && /BULLPEN_HEALING/.test(error.message));
});

const EXAMPLE_JSON = readFileSync(new URL('../config/projects.example.json', import.meta.url), 'utf8');

test('BULLPEN-118: the projects file is BULLPEN_PROJECTS_FILE, else projects.json in the data directory', () => {
  const cases: Array<[NodeJS.ProcessEnv, string]> = [
    [{}, '/data/projects.json'],
    [{ BULLPEN_DATA_DIR: '/var/bullpen' }, '/var/bullpen/projects.json'],
    [{ BULLPEN_DATA_DIR: '' }, '/data/projects.json'],
    [{ BULLPEN_PROJECTS_FILE: '/etc/bullpen/p.json', BULLPEN_DATA_DIR: '/var/bullpen' }, '/etc/bullpen/p.json'],
  ];
  for (const [env, expected] of cases) assert.equal(projectsFilePath(env), expected, JSON.stringify(env));
});

test('BULLPEN-118: a missing, empty or example projects file stops startup with a message naming the path', () => {
  const missing = (): string => {
    throw new Error('ENOENT: no such file');
  };
  assert.throws(
    () => readProjectsFile({}, missing),
    (error: unknown) => error instanceof ProjectsFileError && /\/data\/projects\.json/.test(error.message) && /BULLPEN_PROJECTS_FILE/.test(error.message),
  );
  assert.throws(
    () => readProjectsFile({}, () => '  \n'),
    (error: unknown) => error instanceof ProjectsFileError && /empty/.test(error.message),
  );
  assert.throws(
    () => readProjectsFile({ BULLPEN_PROJECTS_FILE: '/app/config/projects.example.json' }, () => EXAMPLE_JSON),
    (error: unknown) => error instanceof ProjectsFileError && /example/.test(error.message),
  );
});

test('BULLPEN-118: the file read is what loadConfig gets, and config/projects.example.json is a valid list with made-up entries', () => {
  const text = readProjectsFile({ BULLPEN_PROJECTS_FILE: '/x/real.json' }, (path) => (path === '/x/real.json' ? EXAMPLE_JSON : ''));
  assert.deepEqual(loadConfig(FULL_ENV, text).projects.map((project) => project.name), ['sample-app', 'sample-site', 'sample-notes']);
  assert.doesNotMatch(EXAMPLE_JSON, /keglab|keving3ng/);
});

test('BULLPEN-130: FACTORY_PHASE defaults to mature, accepts early and rejects anything else', () => {
  assert.equal(loadConfig({ ...FULL_ENV }, PROJECTS_JSON).factoryPhase, 'mature');
  assert.equal(loadConfig({ ...FULL_ENV, FACTORY_PHASE: '' }, PROJECTS_JSON).factoryPhase, 'mature');
  assert.equal(loadConfig({ ...FULL_ENV, FACTORY_PHASE: 'early' }, PROJECTS_JSON).factoryPhase, 'early');
  assert.throws(() => loadConfig({ ...FULL_ENV, FACTORY_PHASE: 'weekly' }, PROJECTS_JSON), (error: unknown) =>
    error instanceof ConfigError && /FACTORY_PHASE/.test(error.message));
});

test('BULLPEN-129: BULLPEN_SHADOW names the shadowed functions, defaults to none, and an unknown name refuses to start', () => {
  assert.deepEqual(loadConfig({ ...FULL_ENV }, PROJECTS_JSON).shadow, { functions: [], dailyTokenCap: 300_000 });
  assert.deepEqual(loadConfig({ ...FULL_ENV, BULLPEN_SHADOW: 'leon_chat', BULLPEN_SHADOW_DAILY_TOKENS: '5000' }, PROJECTS_JSON).shadow, { functions: ['leon_chat'], dailyTokenCap: 5000 });
  assert.throws(() => loadConfig({ ...FULL_ENV, BULLPEN_SHADOW: 'leon_chat,triage' }, PROJECTS_JSON), /BULLPEN_SHADOW/);
  assert.throws(() => loadConfig({ ...FULL_ENV, BULLPEN_SHADOW: 'leon_chat', BULLPEN_LEON_ADVISOR: 'on' }, PROJECTS_JSON), /BULLPEN_LEON_ADVISOR/);
});

const ON_ONLY_FLAGS: Array<[string, string]> = [
  ['BULLPEN_TRUSTED_STARTS', 'trustedStarts'], ['BULLPEN_USAGE_TARGET', 'usageTarget'], ['BULLPEN_LEON_ADVISOR', 'leonAdvisor'],
];

const DEFAULT_ON_FLAGS: Array<[string, string]> = [
  ['BULLPEN_ACT_THEN_TELL', 'actThenTell'], ['BULLPEN_LIVE_CHECK_PROJECTS', 'liveCheckProjects'], ['BULLPEN_SCREENSHOT_DIFF_ROUTES', 'screenshotDiffRoutes'],
  ['BULLPEN_USAGE_OVERRIDE', 'usageOverride'], ['BULLPEN_RUNTIME_SETTINGS', 'runtimeSettings'], ['BULLPEN_CAPTURE', 'capture'], ['BULLPEN_DECISION_QUEUE', 'decisionQueue'],
  ['BULLPEN_CREDENTIAL_PROBE', 'credentialProbe'], ['BULLPEN_SETUP_TIMING', 'setupTiming'], ['BULLPEN_TICKET_PRIORITY', 'ticketPriority'],
  ['BULLPEN_DEP_CACHE', 'depCache'],
];

test('BULLPEN-126, 146: each default-off flag is on only when exactly "on"; BULLPEN-163: the others are on unless exactly "off"', () => {
  const offOnly = [[undefined, false], ['true', false], ['1', false], ['ON', false], ['on', true]] as const;
  const onUnlessOff = [[undefined, true], ['on', true], ['', true], ['OFF', true], ['off', false]] as const;
  const cases = [...ON_ONLY_FLAGS.map(([name, key]) => ({ name, key, values: offOnly })), ...DEFAULT_ON_FLAGS.map(([name, key]) => ({ name, key, values: onUnlessOff }))];
  for (const { name, key, values } of cases) {
    for (const [value, expected] of values) {
      const env = value === undefined ? COORD_ENV : { ...COORD_ENV, [name]: value };
      assert.equal((loadConfig(env, PROJECTS_JSON) as unknown as Record<string, unknown>)[key], expected, `${name}=${String(value)}`);
    }
  }
});

test('BULLPEN-147: live_check_proofs takes release, health, screenshots and refuses anything else', () => {
  const withProofs = (proofs: unknown): string => JSON.stringify([{ ...(JSON.parse(PROJECTS_JSON) as Array<Record<string, unknown>>)[0], live_check_proofs: proofs }]);
  assert.deepEqual(loadConfig({ ...COORD_ENV }, withProofs(['health', 'health', 'screenshots'])).projects[0]?.liveCheckProofs, ['health', 'screenshots']);
  assert.equal(loadConfig({ ...COORD_ENV }, PROJECTS_JSON).projects[0]?.liveCheckProofs, undefined);
  assert.throws(() => loadConfig({ ...COORD_ENV }, withProofs(['ui:smoke'])), /live_check_proofs/);
});

test('BULLPEN-288: hand-offs default to suggestions with no agents, and only a complete agent entry is accepted', () => {
  assert.deepEqual(loadConfig(FULL_ENV, PROJECTS_JSON).reroute, { mode: 'shadow', agents: [] });
  const agent = { name: 'codex-mac', handles: ['needs_bigger_model'], workbench_projects: ['site'], workbench_write: true };
  const load = (agents: unknown, mode = 'on') => loadConfig({ ...FULL_ENV, BULLPEN_REROUTE: mode, BULLPEN_REROUTE_AGENTS: typeof agents === 'string' ? agents : JSON.stringify(agents) }, PROJECTS_JSON).reroute;
  assert.deepEqual(load([agent]), { mode: 'on', agents: [{ name: 'codex-mac', handles: ['needs_bigger_model'], workbenchProjects: ['site'], workbenchWrite: true }] });
  const { workbench_write: _write, ...untrusted } = agent;
  const refused: Array<[string, unknown]> = [
    ['not JSON', '{'], ['no explicit write trust', [untrusted]], ['a policy reason', [{ ...agent, handles: ['code_in_docs_project'] }]], ['a Mac step', [{ ...agent, handles: ['needs_kevins_mac'] }]],
    ['one of Bullpen\'s own agents', [{ ...agent, name: 'bullpen-leon' }]], ['BULLPEN-176: Kevin\'s laptop agent', [{ ...agent, name: 'foreground' }]], ['twice the same agent', [agent, agent]], ['no projects', [{ ...agent, workbench_projects: [] }]],
  ];
  for (const [label, agents] of refused) assert.throws(() => load(agents), ConfigError, label);
  assert.throws(() => load([agent], 'live'), ConfigError);
});

test('BULLPEN infra path: off by default; BULLPEN_INFRA_BRANCHES=on alone adds the infra project, side-branch only and never public', () => {
  const env = { ...FULL_ENV, BULLPEN_PUBLIC_PROJECTS: 'all' };
  for (const flag of [undefined, '', 'off', 'true', '1']) {
    const off = loadConfig(flag === undefined ? env : { ...env, BULLPEN_INFRA_BRANCHES: flag }, PROJECTS_JSON);
    assert.deepEqual(off.projects, loadConfig(env, PROJECTS_JSON).projects, String(flag));
    assert.ok(!off.projects.some((project) => project.sideBranch === true));
  }
  const listed = JSON.stringify([{ name: 'p', workbench_project: 'p', repo: 'https://github.com/o/p.git', test_command: ['t'], deploy: { kind: 'push' } }]);
  const on = loadConfig({ ...env, BULLPEN_INFRA_BRANCHES: 'on' }, listed);
  const infra = on.projects.find((project) => project.name === 'infra');
  assert.equal(infra?.sideBranch, true);
  assert.equal(infra?.repo, on.kegCliRepo);
  assert.deepEqual(infra?.deploy, { kind: 'none' });
  assert.equal(infra?.githubTokenSecret, 'github-keg-cli-token');
  assert.ok(infra?.deniedPaths?.includes('.github/**'));
  assert.deepEqual(on.publicProjects, ['p']);
});

test('BULLPEN infra path: a second route to infra in projects.json, or naming the write token anywhere, refuses to start', () => {
  const entry = { name: 'x', workbench_project: 'x', repo: 'https://github.com/o/x.git', test_command: ['t'], deploy: { kind: 'none' } };
  for (const second of [{ name: 'infra' }, { name: 'jonas-config' }, { workbench_project: 'infra' }, { ticket_prefix: 'infra' }, { repo: 'https://github.com/keving3ng/jonas-config' }]) {
    assert.throws(() => loadConfig({ ...FULL_ENV, BULLPEN_INFRA_BRANCHES: 'on' }, JSON.stringify([{ ...entry, ...second }])), /remove .* from projects.json/, JSON.stringify(second));
  }
  assert.throws(() => loadConfig(FULL_ENV, JSON.stringify([{ ...entry, github_token_secret: 'github-token-infra-branches' }])), /reserved for Bullpen's own side-branch push/);
});

test('BULLPEN-656: BULLPEN_BECKWITH_PROJECTS is unset by default and lists only unprotected container projects', () => {
  const listener = { BULLPEN_AGENT_BIND: 'bullpen', BULLPEN_AGENT_SOURCES: '172.18.0.2' };
  const site = { ...BASE_PROJECT, deploy: { kind: 'none' } };
  const json = projectsFor([
    { ...site, name: 'site' },
    { ...site, name: 'jem' },
    { ...site, name: 'aliased', workbench_project: 'bench' },
    { ...BASE_PROJECT, name: 'served', deploy: { kind: 'keg', keg_service: 's', command: ['d'] }, health_url: 'https://s.example/' },
  ]);
  assert.equal('beckwithProjects' in loadConfig(FULL_ENV, json), false);
  assert.deepEqual(loadConfig({ ...FULL_ENV, ...listener, BULLPEN_BECKWITH_PROJECTS: 'site' }, json).beckwithProjects, ['site']);
  for (const name of ['jem', 'aliased', 'served', 'missing']) {
    assert.throws(() => loadConfig({ ...FULL_ENV, ...listener, BULLPEN_BECKWITH_PROJECTS: name }, json), ConfigError, name);
  }
  assert.throws(() => loadConfig({ ...FULL_ENV, BULLPEN_BECKWITH_PROJECTS: 'site' }, json), ConfigError);
});

test('BULLPEN-697: the API-credit grant needs both instants in order, and the essential reserve defaults to 40', () => {
  const start = '2026-12-27T00:00:00Z';
  const end = '2027-01-27T15:55:00Z';
  const set = loadConfig({ ...FULL_ENV, BULLPEN_API_CREDIT_GRANT_START: start, BULLPEN_API_CREDIT_GRANT_END: end }, PROJECTS_JSON);
  assert.deepEqual(set.failoverCaps.apiCreditGrant, { start: new Date(start), end: new Date(end) });
  assert.equal(set.failoverCaps.apiCreditReserveUsd, 40);
  for (const bad of [{ BULLPEN_API_CREDIT_GRANT_START: start }, { BULLPEN_API_CREDIT_GRANT_START: end, BULLPEN_API_CREDIT_GRANT_END: start }, { BULLPEN_API_CREDIT_GRANT_START: '2026-12-27', BULLPEN_API_CREDIT_GRANT_END: end }]) {
    assert.throws(() => loadConfig({ ...FULL_ENV, ...bad }, PROJECTS_JSON), /BULLPEN_API_CREDIT_GRANT/, JSON.stringify(bad));
  }
});

test('BULLPEN-806: app tokens can be switched on only for ordinary projects with slot users, and the refusal says why', () => {
  const sample = (JSON.parse(PROJECTS_JSON) as Record<string, unknown>[])[0] ?? {};
  const ordinary = { ...sample, name: 'ordinary', deploy: { kind: 'push' } };
  const guarded = { ...ordinary, name: 'guarded', denied_paths: ['secrets/**'] };
  const projects = JSON.stringify([ordinary, guarded, { ...ordinary, name: 'boxed' }, { ...ordinary, name: 'remote' }]);
  const env: NodeJS.ProcessEnv = { ...FULL_ENV, BULLPEN_COORD_UID: '1001', BULLPEN_COORD_GID: '1001', BULLPEN_COORD_SLOT_UID_BASE: '1101', BULLPEN_APP_TOKEN_PROJECTS: 'ordinary' };
  const listener = { BULLPEN_AGENT_PORT: '8411', BULLPEN_AGENT_BIND: '10.0.0.1', BULLPEN_AGENT_SOURCES: '10.0.0.2' };
  assert.deepEqual(loadConfig(env, projects).appTokenProjects, ['ordinary']);
  assert.equal(loadConfig({ ...env, BULLPEN_APP_TOKEN_PROJECTS: '' }, projects).appTokenProjects, undefined);
  const cases: [NodeJS.ProcessEnv, RegExp][] = [
    [{ BULLPEN_APP_TOKEN_PROJECTS: 'ghost' }, /ghost is not a known project/],
    [{ BULLPEN_APP_TOKEN_PROJECTS: 'guarded' }, /guarded has denied_paths/],
    [{ BULLPEN_APP_TOKEN_PROJECTS: 'boxed', BULLPEN_CONTAINER_PROJECTS: 'boxed', ...listener }, /boxed runs in a container/],
    [{ BULLPEN_APP_TOKEN_PROJECTS: 'remote', BULLPEN_BECKWITH_PROJECTS: 'remote', ...listener }, /remote may run on beckwith/],
    [{ BULLPEN_COORD_SLOT_UID_BASE: '' }, /needs BULLPEN_COORD_SLOT_UID_BASE/],
  ];
  for (const [extra, refusal] of cases) assert.throws(() => loadConfig({ ...env, ...extra }, projects), refusal, String(refusal));
});
