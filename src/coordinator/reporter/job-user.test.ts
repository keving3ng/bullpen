import assert from 'node:assert/strict';
import { test } from 'node:test';
import { linuxOnly } from '../../linux-only.js';
import { isLiveProcessOf, killUserProcesses, procTable } from './job-user.js';
import type { ProcessTable, Scan } from './job-user.js';

const USER = { uid: 1006, gid: 1006 };
const CLEAN = { live: 0, vanished: false };

function table(scans: Scan[], helperFails = false): ProcessTable & { calls: string[] } {
  const calls: string[] = [];
  let clock = 0;
  return {
    calls,
    killAll: async () => {
      calls.push('kill');
      if (helperFails) throw new Error('helper stopped by the job');
    },
    scan: () => {
      calls.push('scan');
      return scans.shift() ?? scans.at(-1) ?? CLEAN;
    },
    now: () => (clock += 1_000),
  };
}

test('BULLPEN-527: the job is killed again until several scans in a row find nothing', async () => {
  const processes = table([{ live: 2, vanished: false }, CLEAN, { live: 0, vanished: true }, CLEAN, CLEAN, CLEAN]);
  await killUserProcesses(USER, processes);
  assert.deepEqual(processes.calls, ['kill', 'scan', 'kill', 'scan', 'scan', 'kill', 'scan', 'scan', 'scan']);
});

test('BULLPEN-527: killing the job fails when its processes stay', async () => {
  const stuck: ProcessTable = { ...table([], true), scan: () => ({ live: 1, vanished: false }) };
  await assert.rejects(killUserProcesses(USER, stuck), /not confirmed killed/);
});

test('BULLPEN-527: a zombie whose threads still run counts as live', () => {
  const status = (state: string, threads: number): string => `State:\t${state} (x)\nUid:\t1006\t1006\t1006\t1006\nThreads:\t${threads}\n`;
  const cases: [string, number, boolean][] = [['Z', 1, false], ['Z', 3, true], ['X', 1, false], ['T', 1, true], ['S', 1, true]];
  for (const [state, threads, live] of cases) assert.equal(isLiveProcessOf(status(state, threads), USER.uid), live, `${state} ${threads}`);
});

test('BULLPEN-527: the process table sees this user running processes', linuxOnly('reads /proc'), () => {
  assert.ok(procTable.scan(process.getuid?.() ?? 0).live > 0);
});
