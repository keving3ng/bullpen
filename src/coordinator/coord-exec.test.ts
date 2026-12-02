import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coordExecOptions, createCoordExec, KILL_ALL_COORD_PROCESSES, removeTreeCommand } from './coord-exec.js';

test('coordExecOptions carries the coord uid/gid and a PATH-only env when configured', () => {
  const options = coordExecOptions('/', { uid: 1001, gid: 1002 });
  assert.equal(options.uid, 1001);
  assert.equal(options.gid, 1002);
  assert.deepEqual(Object.keys(options.env ?? {}), process.env['PATH'] === undefined ? [] : ['PATH']);
});

test('coordExecOptions carries no uid/gid when isolation is off', () => {
  const options = coordExecOptions('/', undefined);
  assert.equal('uid' in options, false);
  assert.equal('gid' in options, false);
});

test('the kill command signals every process of the calling uid', () => {
  assert.deepEqual(KILL_ALL_COORD_PROCESSES, ['sh', '-c', 'kill -KILL -1']);
});

test('createCoordExec runs a command and reports its exit code', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'bullpen-coordexec-')), 'tree');
  mkdirSync(join(dir, 'nested'), { recursive: true });
  const exec = createCoordExec(undefined);
  assert.equal((await exec(removeTreeCommand(dir), '/')).code, 0);
  assert.equal(existsSync(dir), false);
  assert.notEqual((await exec(['false'], '/')).code, 0);
});

test('createCoordExec reports a spawn failure separately from a non-zero exit', async () => {
  const exec = createCoordExec(undefined);
  const missing = await exec(['/nonexistent/bullpen-no-such-binary'], '/');
  assert.notEqual(missing.code, 0);
  assert.equal(missing.spawnError, 'ENOENT');
  const failed = await exec(['false'], '/');
  assert.equal(failed.spawnError, undefined);
});
