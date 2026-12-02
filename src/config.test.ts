import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ConfigError, loadConfig } from './config.js';

const PROJECTS_JSON = readFileSync(new URL('../config/projects.json', import.meta.url), 'utf8');

const FULL_ENV: NodeJS.ProcessEnv = {
  WORKBENCH_URL: 'http://workbench.test',
  KEG_URL: 'http://keg.test',
  BAO_ADDR: 'http://bao.test',
  BAO_ROLE_ID: 'role-id',
  BAO_SECRET_ID_FILE: '/run/secrets/bao-secret-id',
  TELEGRAM_OWNER_ID: '123',
  BULLPEN_GIT_NAME: 'Test Committer',
  BULLPEN_GIT_EMAIL: 'committer@example.invalid',
};

test('loads a full env', () => {
  const config = loadConfig(FULL_ENV, PROJECTS_JSON);
  assert.equal(config.dataDir, '/data');
  assert.equal(config.telegramOwnerId, 123);
  assert.equal(config.kegConnectIp, undefined);
  assert.equal(config.projects[0]?.kegService, 'overpour');
  assert.equal(config.projects[0]?.workbenchProject, 'pour');
  assert.deepEqual(config.projects[0]?.testCommand, ['npm', 'run', 'build']);
  assert.deepEqual(config.gitIdentity, { name: 'Test Committer', email: 'committer@example.invalid' });
});

test('day-one projects are overpour only', () => {
  assert.deepEqual(loadConfig(FULL_ENV, PROJECTS_JSON).projects.map((project) => project.name), ['overpour']);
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

test('treats an empty KEG_CONNECT_IP as unset', () => {
  const config = loadConfig({ ...FULL_ENV, KEG_CONNECT_IP: '' }, PROJECTS_JSON);
  assert.equal(config.kegConnectIp, undefined);
});
