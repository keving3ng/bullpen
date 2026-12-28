import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CoordExecResult } from '../coordinator/coord-exec.js';
import { SWEEP_ATTEMPTS, sweepTestUser } from './test-user-sweep.js';

const USER = { uid: 1009, gid: 1009 };
const CLEAN: CoordExecResult = { code: 0, stdout: '', stderr: '' };
const NOBODY: CoordExecResult = { code: 1, stdout: '', stderr: 'sh: 1: kill: No such process\n' };

test('BULLPEN-675: the test user sweep passes only when kill ran cleanly and no process of that user is left', async () => {
  const cases: Array<[string, CoordExecResult, number, RegExp | undefined]> = [
    ['nothing to kill', NOBODY, 0, undefined],
    ['all killed', CLEAN, 0, undefined],
    ['gone on a later try', CLEAN, 2, undefined],
    ['never gone', CLEAN, SWEEP_ATTEMPTS, /still has processes running: 42/],
    ['not permitted', { code: 1, stdout: '', stderr: 'sh: 1: kill: Operation not permitted' }, 0, /Operation not permitted/],
    ['could not spawn', { code: 1, stdout: '', stderr: '', spawnError: 'EAGAIN' }, 0, /EAGAIN/],
    ['timed out or signalled', { code: 1, stdout: '', stderr: '', spawnError: 'unknown exec failure' }, 0, /did not run to its end/],
    ['failed silently', { code: 2, stdout: '', stderr: '' }, 0, /kill exited 2/],
  ];
  for (const [name, result, aliveFor, failure] of cases) {
    let looks = 0;
    const sweep = sweepTestUser(USER, { exec: async () => result, ownUid: 0, processes: () => (looks++ < aliveFor ? [{ pid: 42, uid: USER.uid }, { pid: 7, uid: 1001 }] : [{ pid: 7, uid: 1001 }]) });
    if (failure === undefined) await sweep;
    else await assert.rejects(sweep, failure, name);
  }
});

test('BULLPEN-675: the sweep never runs as Bullpen or root, and an unreadable process list fails it', async () => {
  const ran: string[][] = [];
  const exec = async (args: string[]): Promise<CoordExecResult> => { ran.push(args); return CLEAN; };
  for (const [user, ownUid] of [[{ uid: 0, gid: 0 }, 501], [USER, USER.uid]] as const) {
    await assert.rejects(sweepTestUser(user, { exec, ownUid, processes: () => [] }), /cannot be swept/);
  }
  assert.deepEqual(ran, []);
  await assert.rejects(sweepTestUser(USER, { exec, ownUid: 0, processes: () => { throw new Error('no /proc'); } }), /no \/proc/);
});
