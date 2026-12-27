import assert from 'node:assert/strict';
import { test } from 'node:test';
import { linuxOnly } from '../../linux-only.js';
import { killUserProcesses, procTable } from './job-user.js';
import type { ProcessTable } from './job-user.js';

const USER = { uid: 1006, gid: 1006 };

function table(live: number[], survives: boolean): ProcessTable & { sent: string[] } {
  const sent: string[] = [];
  let clock = 0;
  return {
    sent,
    listLive: () => [...live],
    signal: (pid, signal) => {
      sent.push(`${signal} ${pid}`);
      if (signal === 'SIGKILL' && !survives) live.splice(live.indexOf(pid), 1);
    },
    now: () => (clock += 3_000),
  };
}

test('BULLPEN-527: the job processes are stopped, then killed, until none is left', async () => {
  const processes = table([7, 8], false);
  await killUserProcesses(USER, processes);
  assert.deepEqual(processes.sent, ['SIGSTOP 7', 'SIGSTOP 8', 'SIGKILL 7', 'SIGKILL 8']);
});

test('BULLPEN-527: killing the job gives up after a deadline', async () => {
  await assert.rejects(killUserProcesses(USER, table([7], true)), /still running/);
});

test('BULLPEN-527: the process table lists this user running processes', linuxOnly('reads /proc'), () => {
  assert.ok(procTable.listLive(process.getuid?.() ?? 0).includes(process.pid));
});
