import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setImmediate as settle, setTimeout as sleep } from 'node:timers/promises';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { CommandGate, isHeavyCommand } from './command-gate.js';
import type { CommandSample } from './command-gate.js';
import { COMMAND_GATE_URL_ENV, startCommandGateServer } from './command-gate-server.js';
import { ResourceGuard } from './resource-guard.js';
import type { ProcEntry } from './resource-guard.js';

const MIB = 1024 * 1024;
const HOUR_MS = 3_600_000;
const SHORT_WAIT_MS = 20;

interface Setup {
  gate: CommandGate;
  ask: (runId: string, command?: string, signal?: AbortSignal) => () => Promise<boolean>;
  see: (totalMiB: number, commands: Array<[string, string, number]>) => void;
  later: (ms: number) => void;
}

function setup(maxWaitMs = HOUR_MS): Setup {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  let now = 0;
  const gate = new CommandGate({ db, record: (event) => appendEvent(db, redactor, event), maxWaitMs, now: () => now });
  return {
    gate,
    ask: (runId, command = 'npm test', signal = new AbortController().signal) => {
      let started = false;
      void gate.acquire(runId, command, signal).then(() => { started = true; });
      return async () => {
        await settle();
        return started;
      };
    },
    see: (totalMiB, commands) => gate.observe({
      capBytes: 3000 * MIB,
      totalBytes: totalMiB * MIB,
      commands: commands.map(([runId, key, rssMiB]): CommandSample => ({ runId, key, rssBytes: rssMiB * MIB })),
    }),
    later: (ms) => { now += ms; },
  };
}

function learn(s: Setup): void {
  void s.ask('seed');
  s.see(1000, [['seed', 's', 800]]);
  s.see(200, []);
}

test('BULLPEN command gate: heavy commands of other runs start only while their measured memory fits', async () => {
  const s = setup();
  learn(s);
  s.see(1000, []);
  assert.equal(await s.ask('a')(), true);
  assert.equal(await s.ask('b')(), true, '1000 held + 800 for a, not yet started, + 800 fits 3000');
  const third = s.ask('c');
  assert.equal(await third(), false);
  assert.equal(await s.ask('c', 'git status')(), true, 'light commands never wait');
  assert.equal(s.gate.isWaiting('c'), true);
  s.see(2600, [['a', 'a1', 800], ['b', 'b1', 800]]);
  assert.equal(await third(), false);
  s.see(1800, [['b', 'b1', 800]]);
  assert.equal(await third(), true, 'the slot of a command that is gone, crashed or finished, is free');
  assert.equal(s.gate.isWaiting('c'), false);
});

test('BULLPEN command gate: a run is never blocked by its own commands, and an unused slot lapses', async () => {
  const s = setup();
  const first = s.ask('a');
  s.see(2900, []);
  assert.equal(await first(), true);
  assert.equal(await s.ask('a')(), true);
  const other = s.ask('b');
  assert.equal(await other(), false, 'with nothing measured yet, one run at a time');
  s.later(29_000);
  s.see(2900, []);
  assert.equal(await other(), false);
  s.later(2_000);
  s.see(2900, []);
  assert.equal(await other(), true);
});

test('BULLPEN command gate: no command waits past the limit, and one that gives up leaves the queue', async () => {
  const s = setup(SHORT_WAIT_MS);
  s.see(2900, []);
  void s.ask('a');
  const gone = new AbortController();
  void s.ask('b', 'npm test', gone.signal);
  gone.abort();
  assert.equal(s.gate.isWaiting('b'), false);
  const patient = s.ask('c');
  assert.equal(await patient(), false);
  await sleep(SHORT_WAIT_MS * 3);
  assert.equal(await patient(), true);
});

test('BULLPEN command gate: which commands take a slot', () => {
  const cases: Array<[string, boolean]> = [
    ['npm test', true], ['cd web && npm run ui:smoke >log 2>&1', true], ['npm ci --ignore-scripts', true], ['npx tsc -p .', true],
    ['node --test dist/a.test.js', true], ['cargo build --release', true], ['git log --oneline', false], ['cat package.json', false], ['npm view zod version', false],
  ];
  for (const [command, heavy] of cases) assert.equal(isHeavyCommand(command), heavy, command);
});

test('BULLPEN command gate: the hook waits for its turn over loopback, and lets the command run if Bullpen is gone', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const gate = new CommandGate({ db, record: (event) => appendEvent(db, redactor, event), maxWaitMs: HOUR_MS });
  const root: ProcEntry = { pid: 100, ppid: 7, uid: 1001, comm: 'claude', rssBytes: 2900 * MIB, startTicks: 1, ageMs: 1 };
  const guard = new ResourceGuard({
    proc: { list: async () => [root], cmdline: async () => '', signal: () => undefined, setOomScoreAdj: async () => undefined },
    limits: async () => ({ memoryCapBytes: 3000 * MIB, commandMaxMs: HOUR_MS }),
    roots: () => [{ pid: 100, runId: 'b', project: 'p', ticket: 'T-1', agent: 'x', directive: 0 }],
    coordUids: [1001],
    selfPid: 7,
    notify: async () => undefined,
    record: () => undefined,
    observed: (sample) => gate.observe(sample),
  });
  await guard.check();
  const server = await startCommandGateServer(gate, HOUR_MS);
  const hook = async (url: string): Promise<number | null> => {
    const child = spawn('sh', ['-c', server.hook.command], { env: { ...process.env, [COMMAND_GATE_URL_ENV]: url }, stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm test' } }));
    const [code] = (await once(child, 'exit')) as [number | null];
    return code;
  };
  await gate.acquire('a', 'npm test', new AbortController().signal);
  const waiting = hook(server.urlFor('b'));
  while (!gate.isWaiting('b')) await sleep(SHORT_WAIT_MS);
  assert.equal(await hook(`${server.urlFor('b')}0`), 0, 'a wrong token is turned away without holding the command');
  await gate.acquire('a', 'ls', new AbortController().signal);
  assert.equal(gate.isWaiting('b'), true);
  await server.close();
  assert.equal(await waiting, 0);
  assert.equal(gate.isWaiting('b'), false);
});
