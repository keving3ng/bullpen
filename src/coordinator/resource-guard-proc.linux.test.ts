import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NewEvent } from '../store/events.js';
import { createCoordExec } from './coord-exec.js';
import { notifyCommand, realProcSource, ResourceGuard } from './resource-guard.js';
import type { GuardRoot, ResourceLimits } from './resource-guard.js';

const MIB = 1024 * 1024;
const MINUTE = 60_000;
const ROOT: GuardRoot = { pid: 100, runId: 'run-1', project: 'vivi', ticket: 'VIVI-82', agent: 'coord-vivi', directive: 0 };

function fakeCoordinator(command: string): { pid: number; output: Promise<string> } {
  const file = join(mkdtempSync(join(tmpdir(), 'bullpen-guard-')), 'task.output');
  const fd = openSync(file, 'a');
  const child = spawn('sh', ['-c', `${command} & wait $!; echo "exit=$?"`], { stdio: ['ignore', fd, fd], detached: true });
  closeSync(fd);
  const output = new Promise<string>((resolve) => child.on('close', () => resolve(readFileSync(file, 'utf8'))));
  if (child.pid === undefined) throw new Error('spawn failed');
  return { pid: child.pid, output };
}

function realGuard(rootPid: number, limits: ResourceLimits, events: NewEvent[], minMemoryStopBytes?: number): ResourceGuard {
  const exec = createCoordExec(undefined);
  return new ResourceGuard({
    proc: realProcSource,
    limits: async () => limits,
    roots: () => [{ ...ROOT, pid: rootPid }],
    coordUids: [],
    selfPid: process.pid,
    notify: async (pid, _uid, message) => {
      const result = await exec(notifyCommand(pid, message), '/');
      if (result.code !== 0) throw new Error(result.stderr);
    },
    record: (event) => {
      if (event.payload['action'] !== 'limits') events.push(event);
    },
    killGraceMs: 500,
    ...(minMemoryStopBytes === undefined ? {} : { minMemoryStopBytes }),
  });
}


test('real process: a command past the time limit is stopped, the coordinator reads why and carries on', async () => {
  const coordinator = fakeCoordinator(`sh -c 'sleep 600; true'`);
  const events: NewEvent[] = [];
  const guard = realGuard(coordinator.pid, { memoryCapBytes: 64 * 1024 * MIB, commandMaxMs: 200 }, events);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const started = Date.now();
  await guard.check();
  if (events.length === 0) process.kill(-coordinator.pid, 'SIGKILL');
  const output = await coordinator.output;
  await guard.settled();
  assert.ok(Date.now() - started < 60_000);
  assert.match(output, /\[bullpen\] Bullpen stopped this command/);
  assert.match(output, /exit=143/);
  assert.equal(events[0]?.payload['reason'], 'time');
  assert.match(String(events[0]?.payload['command']), /sh -c sleep 600; true/);
});

test('real process: a command over the memory cap is stopped and recorded; the event loop stays responsive', async () => {
  const hog = `${JSON.stringify(process.execPath)} -e "globalThis.b = Buffer.alloc(64 * 1024 * 1024, 1); setInterval(() => {}, 1000)"`;
  const coordinator = fakeCoordinator(hog);
  const events: NewEvent[] = [];
  const guard = realGuard(coordinator.pid, { memoryCapBytes: 64 * MIB, commandMaxMs: 10 * MINUTE }, events, 32 * MIB);
  const rssOf = async (): Promise<number> => (await realProcSource.list()).filter((entry) => entry.ppid === coordinator.pid).reduce((sum, entry) => sum + entry.rssBytes, 0);
  const deadline = Date.now() + 60_000;
  while ((await rssOf()) <= 80 * MIB && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  let ticks = 0;
  const ticker = setInterval(() => {
    ticks += 1;
  }, 10);
  await guard.check();
  if (events.length === 0) process.kill(-coordinator.pid, 'SIGKILL');
  const output = await coordinator.output;
  await guard.settled();
  clearInterval(ticker);
  assert.ok(ticks > 0);
  assert.match(output, /\[bullpen\] Bullpen stopped this command \(SIGTERM, then SIGKILL\): it used \d+ MiB/);
  assert.match(output, /exit=143/);
  assert.equal(events[0]?.kind, 'resource_limit');
  assert.equal(events[0]?.payload['reason'], 'memory');
});

test('the real worker /proc source lists this process and reads its cmdline', async () => {
  const entries = await realProcSource.list();
  const self = entries.find((entry) => entry.pid === process.pid);
  assert.ok(self);
  assert.ok(self.rssBytes > 0);
  assert.match(await realProcSource.cmdline(process.pid), /node/);
});
