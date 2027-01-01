import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setImmediate as settle, setTimeout as sleep } from 'node:timers/promises';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { CommandGate, commandGateMaxWaitMs } from './command-gate.js';
import { isHeavyCommand } from './heavy-command.js';
import type { CommandSample } from './command-gate.js';
import { COMMAND_GATE_URL_ENV, startCommandGateServer } from './command-gate-server.js';
import { ResourceGuard } from './resource-guard.js';
import type { ProcEntry } from './resource-guard.js';

const MIB = 1024 * 1024;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const SHORT_WAIT_MS = 20;

interface Setup {
  gate: CommandGate;
  ask: (runId: string, command?: string, signal?: AbortSignal) => () => Promise<boolean>;
  see: (totalMiB: number, commands: Array<[string, string, number, number?]>, releaseMiB?: number) => void;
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
    see: (totalMiB, commands, releaseMiB = 0) => gate.observe({
      releaseTestBytes: releaseMiB * MIB,
      capBytes: 3000 * MIB,
      totalBytes: totalMiB * MIB,
      commands: commands.map(([runId, key, rssMiB, ageMs = 0]): CommandSample => ({ runId, key, rssBytes: rssMiB * MIB, ageMs })),
    }),
    later: (ms) => { now += ms; },
  };
}

function learn(s: Setup, peakMiB = 800, key = 's'): void {
  void s.ask('seed');
  s.see(1000, [['seed', key, peakMiB]]);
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

test('BULLPEN command gate: until a peak is recorded a run is not blocked by its own commands, and an unused slot lapses', async () => {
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

test('BULLPEN-690: room is kept for a large command, not a typical one', async () => {
  const s = setup();
  const peaks = [400, 400, 400, 400, 400, 400, 400, 400, 1600, 1600];
  peaks.forEach((peak, index) => learn(s, peak, `s${index}`));
  s.see(1000, []);
  assert.equal(await s.ask('a')(), true);
  const second = s.ask('b');
  assert.equal(await second(), false, '1000 held + 1600 for a + 1600 for b is over 3000');
  s.see(1000, [['a', 'a1', 400]]);
  assert.equal(await second(), false);
  s.see(1000, []);
  assert.equal(await second(), true);
});

interface Load {
  runs: number;
  commandsPerRun: number;
  peaksMiB: readonly number[];
  commandMs?: number;
  releaseMiB?: number;
}

interface Outcome {
  stopped: number;
  finished: number;
}

const RELEASE_UID = 1002;
const RAMP_MS = 20_000;
const COMMAND_MS = 60_000;
const SUITE_MS = 7 * 60_000;
const POLL_MS = 2_000;
const MAX_POLLS = 2_000;

async function simulate(load: Load, gated: boolean, longestWait: (ms: number) => void = () => undefined): Promise<Outcome> {
  const commandMs = load.commandMs ?? COMMAND_MS;
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const never = new AbortController().signal;
  for (const peakMiB of load.peaksMiB) appendEvent(db, redactor, { actor: 'bullpen', kind: 'command_memory', payload: { runId: 'past', peakMiB, waitedMs: 0 } });
  let now = 0;
  const gate = new CommandGate({ db, record: (event) => appendEvent(db, redactor, event), maxWaitMs: HOUR_MS, now: () => now });
  const process = { uid: 1001, startTicks: 1, ageMs: 1 };
  const coordinators = Array.from({ length: load.runs }, (_, run): ProcEntry => ({ ...process, pid: 100 + run, ppid: 7, comm: 'claude', rssBytes: 250 * MIB }));
  const running = new Map<number, { startedAt: number; ppid: number; peakBytes: number }>();
  const stopped = new Set<number>();
  const guard = new ResourceGuard({
    proc: {
      list: async () => [
        ...coordinators,
        ...(now < commandMs ? [{ ...process, pid: 90, ppid: 1, uid: RELEASE_UID, comm: 'node', rssBytes: (load.releaseMiB ?? 0) * MIB }] : []),
        ...[...running].map(([pid, each]): ProcEntry => ({ ...process, pid, ppid: each.ppid, comm: 'node', rssBytes: Math.min(1, (now - each.startedAt + POLL_MS) / RAMP_MS) * each.peakBytes })),
      ],
      cmdline: async () => '',
      signal: (pid) => { stopped.add(pid); },
      setOomScoreAdj: async () => undefined,
    },
    limits: async () => ({ memoryCapBytes: 5632 * MIB, commandMaxMs: HOUR_MS }),
    roots: () => coordinators.map(({ pid }) => ({ pid, runId: `run-${pid}`, project: 'p', ticket: 'T-1', agent: 'x', directive: 0 })),
    coordUids: [1001],
    countedUids: [RELEASE_UID],
    selfPid: 7,
    killGraceMs: 1,
    notify: async () => undefined,
    record: () => undefined,
    observed: (sample) => gate.observe(sample),
  });
  await guard.check();
  const total = load.runs * load.commandsPerRun;
  for (let index = 0; index < total; index += 1) {
    const ppid = 100 + (index % load.runs);
    const start = (): void => { longestWait(now); running.set(1000 + index, { startedAt: now, ppid, peakBytes: (load.peaksMiB[index % load.peaksMiB.length] ?? 0) * MIB }); };
    if (gated) void gate.acquire(`run-${ppid}`, 'npm test', never).then(start);
    else start();
  }
  let finished = 0;
  for (let poll = 0; poll < MAX_POLLS && finished + stopped.size < total; poll += 1) {
    await settle();
    now += POLL_MS;
    await guard.check();
    for (const pid of stopped) running.delete(pid);
    const done = [...running].filter(([, each]) => now - each.startedAt >= commandMs);
    for (const [pid] of done) running.delete(pid);
    finished += done.length;
  }
  await guard.settled();
  return { stopped: stopped.size, finished };
}

test('BULLPEN-690: heavy commands queue instead of being stopped for memory', async () => {
  const mixed = [500, 900, 2500, 1200, 700, 1600];
  const cases: Array<[string, Load]> = [
    ['eight runs start one each', { runs: 8, commandsPerRun: 1, peaksMiB: mixed }],
    ['one run starts four at once', { runs: 1, commandsPerRun: 4, peaksMiB: [1600] }],
    ['eight runs start beside release tests', { runs: 8, commandsPerRun: 1, peaksMiB: [2500], releaseMiB: 1462 }],
    ['five runs start two each', { runs: 5, commandsPerRun: 2, peaksMiB: mixed }],
  ];
  for (const [name, load] of cases) {
    assert.ok((await simulate(load, false)).stopped > 0, `${name}: too much for the cap without the queue`);
    assert.deepEqual(await simulate(load, true), { stopped: 0, finished: load.runs * load.commandsPerRun }, name);
  }
});

test('BULLPEN-690: the limit on a wait outlasts eight full test runs taking turns', async () => {
  let longestMs = 0;
  const outcome = await simulate({ runs: 8, commandsPerRun: 1, peaksMiB: [1462], commandMs: SUITE_MS }, true, (ms) => { longestMs = Math.max(longestMs, ms); });
  assert.deepEqual(outcome, { stopped: 0, finished: 8 });
  assert.ok(longestMs < commandGateMaxWaitMs(45), `the last one waited ${longestMs / 60_000} min, past the limit it would start into full memory`);
});

test('BULLPEN-690: a heavy command waits for release tests and unqueued commands of other runs, but not when waiting frees nothing', async () => {
  const cases: Array<[string, number, number, Array<[string, string, number]>, boolean]> = [
    ['release tests leave room when they end', 2500, 1462, [], false],
    ["another run's unqueued command leaves room when it ends", 2500, 0, [['b', 'b1', 1300]], false],
    ['the coordinators alone fill it', 2900, 0, [], true],
    ["only the run's own command could end", 2500, 0, [['a', 'a1', 1300]], true],
    ['what could end is too small to make room', 2900, 200, [['b', 'b1', 200]], true],
    ['it fits', 2000, 1462, [], true],
  ];
  for (const [name, totalMiB, releaseMiB, commands, starts] of cases) {
    const s = setup();
    learn(s);
    s.see(totalMiB, commands, releaseMiB);
    const asked = s.ask('a');
    assert.equal(await asked(), starts, name);
    s.see(1000, []);
    assert.equal(await asked(), true, `${name}: room again`);
  }
});

test('BULLPEN-861: a heavy command does not wait for a long-lived command of another run, such as a dev server', async () => {
  const s = setup();
  learn(s);
  const servers = (ageMs: number): Array<[string, string, number, number]> => [['a', 'a-server', 700, ageMs], ['b', 'b-server', 700, ageMs]];
  s.see(2500, servers(9 * MINUTE_MS));
  const first = s.ask('a');
  const second = s.ask('b');
  assert.equal(await first(), false, 'a young command may still end and leave room');
  assert.equal(await second(), false);
  s.see(2500, servers(11 * MINUTE_MS));
  assert.equal(await first(), true, 'two runs that each keep a server open no longer wait on each other');
  assert.equal(await second(), false, 'they still take turns');
  s.see(3000, [...servers(12 * MINUTE_MS), ['a', 'a-test', 500]]);
  assert.equal(await second(), false);
  s.see(2500, servers(13 * MINUTE_MS));
  assert.equal(await second(), true);

  const mixed = setup();
  learn(mixed);
  mixed.see(2500, [['b', 'b-server', 700, 11 * MINUTE_MS], ['b', 'b-script', 400]]);
  const waits = mixed.ask('a');
  assert.equal(await waits(), false, 'the young command alone makes enough room');
  mixed.see(2500, [['b', 'b-server', 700, 11 * MINUTE_MS], ['b', 'b-script', 200]]);
  assert.equal(await waits(), true, 'the young command alone is too small, and the server does not count');
});

test('BULLPEN command gate: which commands take a slot', () => {
  const cases: Array<[string, boolean]> = [
    ['npm test', true], ['cd web && npm run ui:smoke >log 2>&1', true], ['npm ci --ignore-scripts', true], ['npx tsc -p .', true],
    ['node --test dist/a.test.js', true], ['node scripts/proof/run-proof.mjs --no-build', true], ['node scripts/build-web.mjs', true], ['node scripts/seed.mjs', false], ['node -e "test()"', false], ['cargo build --release', true], ['git log --oneline', false], ['cat package.json', false], ['npm view zod version', false],
    ['npm --prefix web test', true], ['npm run --silent test', true], ['npx tsx --test a.ts', true], ['npm i', true], ['make check', true], ['yarn build', true],
    ['CI=1 timeout 600 npm test', true], ['git fetch; (cd web && ./node_modules/.bin/vitest run)', true], ['for t in a b; do npm run lint; done', true], ['x=$(npx --yes tsc -p .)', true],
    ['cat <<\'E\' > f\nx\nE\nnpm test', true], ['cat vitest.config.ts', false], ['git add eslint.config.mjs', false], ['grep -rn "npm test" docs', false],
    ['git commit -m "fix tsc error"', false], ['git commit -m "a; npm test"', false], ['ls node_modules/jest', false], ['npm view x && echo build', false],
    ['cat <<\'E\' > notes.md\nnpm test\nE\necho done', false], ['echo ok # && npm test', false], ['git checkout -b npm-check', false],
  ];
  const missedBefore: Array<[string, boolean]> = [
    ['node scripts/compile.mjs', true], ['npm run knip', true], ['node --max-old-space-size=1500 node_modules/typescript/bin/tsc -p .', true],
    ['node --import tsx scripts/build.ts', true], ['bash -lc "cd web && npm run build"', true], ['sh -c "git status"', false], ['bash scripts/check.sh', true], ['./scripts/build.sh --fast', true],
    ['bash scripts/seed.sh', false], ['cat scripts/build.sh', false], ['setsid nohup npm test > log 2>&1 &', true], ['git ls-files | xargs -n 20 npx eslint', true], ['ls | xargs cat', false],
    ['chromium --headless --screenshot=a.png http://localhost:3000', true], ['node /tmp/screenshots.mjs', true], ['python3 shot.py', true], ['python3 -m mypy src', true], ['python3 seed.py', false],
    ['npx astro build', true], ['npx astro dev', false], [`bash -c "bash -c 'npm test'"`, true],
  ];
  for (const [command, heavy] of [...cases, ...missedBefore]) assert.equal(isHeavyCommand(command), heavy, `BULLPEN-690: ${command}`);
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

test('BULLPEN command gate: classifying and accepting a command stays cheap however long it is', async () => {
  const started = performance.now();
  isHeavyCommand(`node ${'--node '.repeat(20_000)}`);
  assert.ok(performance.now() - started < 500, 'repeated --node was quadratic');
  const s = setup();
  s.see(2900, []);
  void s.ask('a');
  const server = await startCommandGateServer(s.gate, HOUR_MS);
  const response = await fetch(server.urlFor('b'), { method: 'POST', body: JSON.stringify({ tool_input: { command: `npm test ${'x'.repeat(100_000)}` } }), signal: AbortSignal.timeout(60_000) });
  assert.equal(response.status, 400);
  await server.close();
});

test('BULLPEN command gate: one run holds and queues a bounded number of commands', async () => {
  const s = setup();
  s.see(1000, []);
  const held = [s.ask('a'), s.ask('a'), s.ask('a'), s.ask('a')];
  for (const each of held) assert.equal(await each(), true);
  const queued = [s.ask('a'), s.ask('a'), s.ask('a'), s.ask('a')];
  for (const each of queued) assert.equal(await each(), false);
  assert.equal(await s.ask('a')(), true, 'past the ceiling it runs untracked');
});

test('BULLPEN command gate: a failing event log neither keeps a finished slot nor stops the guard', async () => {
  const redactor = new Redactor();
  const db = openDatabase(':memory:');
  let broken = false;
  const gate = new CommandGate({
    db,
    record: (event) => {
      if (broken) throw new Error('database or disk is full');
      appendEvent(db, redactor, event);
    },
    maxWaitMs: HOUR_MS,
  });
  const see = (commands: CommandSample[]): void => gate.observe({ capBytes: 3000 * MIB, totalBytes: 2900 * MIB, releaseTestBytes: 0, commands });
  const never = new AbortController().signal;
  see([]);
  await gate.acquire('a', 'npm test', never);
  see([{ runId: 'a', key: 'k', rssBytes: 800 * MIB, ageMs: 0 }]);
  let started = false;
  void gate.acquire('b', 'npm test', never).then(() => { started = true; });
  broken = true;
  assert.throws(() => see([]), /disk is full/);
  await settle();
  assert.equal(started, true);

  const signals: number[] = [];
  const errors: unknown[] = [];
  const root: ProcEntry = { pid: 100, ppid: 7, uid: 1001, comm: 'claude', rssBytes: 200 * MIB, startTicks: 1, ageMs: 1 };
  const guard = new ResourceGuard({
    proc: { list: async () => [root, { ...root, pid: 101, ppid: 100, comm: 'node', rssBytes: 4000 * MIB }], cmdline: async () => '', signal: (pid) => { signals.push(pid); }, setOomScoreAdj: async () => undefined },
    limits: async () => ({ memoryCapBytes: 3000 * MIB, commandMaxMs: HOUR_MS }),
    roots: () => [{ pid: 100, runId: 'a', project: 'p', ticket: 'T-1', agent: 'x', directive: 0 }],
    coordUids: [1001],
    selfPid: 7,
    killGraceMs: 1,
    notify: async () => undefined,
    record: (event) => { if (event.kind === 'error') errors.push(event.payload['message']); },
    observed: () => { throw new Error('database or disk is full'); },
  });
  await guard.check();
  await guard.check();
  await guard.settled();
  assert.ok(signals.includes(101));
  assert.deepEqual(errors, ['database or disk is full']);
});
