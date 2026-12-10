#!/usr/bin/env node
// BULLPEN-91: runs the suite and fails when any test is skipped or marked todo. Directive #32 lets Kevin's own small
// test changes start without a tap but never skip tests; a text check of the diff cannot see a skip through a computed
// name (`test['sk' + 'ip']`), so the runner's own count decides. `.only` needs --test-only, which is never passed.
import { spawn } from 'node:child_process';
import { globSync } from 'node:fs';

// BULLPEN-107: a test that never settles fails after TEST_TIMEOUT_MS, naming itself, instead of hanging the run.
// On Node 24 a timed-out test's leaked timer or process can still keep its file alive, so when the runner prints
// nothing for SILENCE_LIMIT_MS the whole runner process group is killed and the run fails. No legitimate gap is that
// long: every test settles within TEST_TIMEOUT_MS. (--test-force-exit is not used: it drops tests that a file
// registers after an await.)
const TEST_TIMEOUT_MS = 30_000;
const SILENCE_LIMIT_MS = 2 * TEST_TIMEOUT_MS;
const HANG_GUIDANCE =
  `run-tests: a test timed out (${TEST_TIMEOUT_MS} ms per test) or hung: the last ✖ line above ` +
  'names it (its file on Node 22) (BULLPEN-107). Do not raise the timeout: the test waits on real time, a real process ' +
  'or /proc. Inject a clock (node:test mock.timers) or a fake process/proc source so it settles deterministically, ' +
  'and make sure it stops every timer and process it starts.';

// BULLPEN-111: *.linux.test.js files drive real processes through the real /proc, which only Linux has. They run
// wherever npm test runs on Linux (the Docker build, CI); elsewhere they are named as not run, never skipped silently.
const LINUX_ONLY_SUFFIX = '.linux.test.js';
const files = process.argv
  .slice(2)
  .flatMap((pattern) => globSync(pattern))
  .sort();
const onLinux = process.platform === 'linux';
const linuxOnly = files.filter((file) => file.endsWith(LINUX_ONLY_SUFFIX));
const runnable = onLinux ? files : files.filter((file) => !file.endsWith(LINUX_ONLY_SUFFIX));
if (runnable.length === 0) {
  console.error(`run-tests: no test files match ${process.argv.slice(2).join(' ')}`);
  process.exit(1);
}
// On Linux the real-/proc tests must be there: a renamed or missing file fails the run instead of vanishing.
if (onLinux && linuxOnly.length === 0) {
  console.error(
    `run-tests: no *${LINUX_ONLY_SUFFIX} files found; the real-/proc resource-guard tests did not run (BULLPEN-111)`,
  );
  process.exit(1);
}
if (!onLinux && linuxOnly.length > 0) {
  console.error(
    `run-tests: not run on ${process.platform} (Linux only, real /proc; the Docker build and CI run them): ${linuxOnly.join(', ')}`,
  );
}

const args = [
  '--disable-warning=ExperimentalWarning',
  '--test',
  '--test-reporter=spec',
  `--test-timeout=${TEST_TIMEOUT_MS}`,
  ...runnable,
];
// Own process group, so a hang kills the per-file test processes too.
const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'], detached: true });
const killRunner = (signal) => {
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group is already gone.
  }
};
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => killRunner(signal));
let hung = false;
const onSilence = () => {
  hung = true;
  killRunner('SIGKILL');
};
let silenceTimer = setTimeout(onSilence, SILENCE_LIMIT_MS);
let tail = '';
child.on('error', (error) => {
  console.error(`run-tests: could not start the test runner: ${error.message}`);
  process.exitCode = 1;
});
child.stdout.setEncoding('utf8');
child.stdout.on('data', (text) => {
  process.stdout.write(text);
  tail = (tail + text).slice(-4096);
  clearTimeout(silenceTimer);
  silenceTimer = setTimeout(onSilence, SILENCE_LIMIT_MS);
});
child.on('close', (code, signal) => {
  clearTimeout(silenceTimer);
  if (hung || tail.includes('test timed out after')) console.error(HANG_GUIDANCE);
  if (code !== 0) {
    process.exitCode = code ?? 1;
    if (signal !== null) console.error(`run-tests: the test runner stopped on ${signal}`);
    return;
  }
  const count = (name) => {
    const matches = [...tail.matchAll(new RegExp(`^ℹ ${name} (\\d+)$`, 'gmu'))];
    return matches.length === 0 ? undefined : Number(matches.at(-1)[1]);
  };
  const skipped = count('skipped');
  const todo = count('todo');
  if (skipped === undefined || todo === undefined) {
    console.error('run-tests: could not read the skipped and todo counts from the test runner');
    process.exitCode = 1;
  } else if (skipped > 0 || todo > 0) {
    console.error(`run-tests: ${skipped} skipped and ${todo} todo tests; no test may be skipped (BULLPEN-91)`);
    process.exitCode = 1;
  }
});
