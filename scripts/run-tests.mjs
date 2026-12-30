#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { chmodSync, globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { concurrencyArgs } from './test-concurrency.mjs';

const TEST_TIMEOUT_MS = 120_000;
const SILENCE_LIMIT_MS = 2 * TEST_TIMEOUT_MS;
const HANG_GUIDANCE =
  `run-tests: a test timed out (${TEST_TIMEOUT_MS} ms per test) or hung: the last ✖ line above ` +
  'names it (its file on Node 22) (BULLPEN-107). Do not raise the timeout: the test waits on real time, a real process ' +
  'or /proc. Inject a clock (node:test mock.timers) or a fake process/proc source so it settles deterministically, ' +
  'and make sure it stops every timer and process it starts.';

const LIKE_SLASH_TMP = 0o1777;
const RUNNING_REPORTER = new URL('./test-running-reporter.mjs', import.meta.url).href;
const MS_PER_SECOND = 1000;
const LINUX_ONLY_SUFFIX = '.linux.test.js';
const LINUX_ONLY_SKIP = /^\s*﹣ .* # Linux only: \S/gmu;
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

const scratch = mkdtempSync(join(tmpdir(), 'bp-'));
chmodSync(scratch, LIKE_SLASH_TMP);
const runningLog = join(scratch, 'running-files');
const args = [
  '--disable-warning=ExperimentalWarning',
  '--test',
  '--test-reporter=spec',
  '--test-reporter-destination=stdout',
  `--test-reporter=${RUNNING_REPORTER}`,
  `--test-reporter-destination=${runningLog}`,
  `--test-timeout=${TEST_TIMEOUT_MS}`,
  ...concurrencyArgs(),
  ...runnable,
];
const lastRunning = () => {
  try {
    return JSON.parse(readFileSync(runningLog, 'utf8').split('\n').at(-2) ?? '[]');
  } catch (error) {
    console.error(`run-tests: could not read which test files were running: ${error.message}`);
    return [];
  }
};
const removeScratch = () => {
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch (error) {
    console.error(`run-tests: could not remove the tests' temp folder ${scratch}: ${error.message}`);
  }
};
const child = spawn(process.execPath, args, {
  stdio: ['ignore', 'pipe', 'inherit'],
  detached: true,
  env: { ...process.env, TMPDIR: scratch },
});
const killRunner = (signal) => {
  try {
    process.kill(-child.pid, signal);
  } catch {}
};
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => killRunner(signal));
let hung = false;
const onSilence = () => {
  hung = true;
  killRunner('SIGKILL');
};
let silenceTimer = setTimeout(onSilence, SILENCE_LIMIT_MS);
let tail = '';
let output = '';
child.on('error', (error) => {
  console.error(`run-tests: could not start the test runner: ${error.message}`);
  process.exitCode = 1;
});
child.stdout.setEncoding('utf8');
child.stdout.on('data', (text) => {
  process.stdout.write(text);
  tail = (tail + text).slice(-4096);
  output += text;
  clearTimeout(silenceTimer);
  silenceTimer = setTimeout(onSilence, SILENCE_LIMIT_MS);
});
child.on('close', (code, signal) => {
  clearTimeout(silenceTimer);
  if (code !== 0) {
    const silence = hung ? { silenceLimitSeconds: SILENCE_LIMIT_MS / MS_PER_SECOND } : {};
    console.error(`run-tests: ended: ${JSON.stringify({ code, signal, ...silence, running: lastRunning() })}`);
  }
  removeScratch();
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
  const allowedSkips = onLinux ? 0 : [...output.matchAll(LINUX_ONLY_SKIP)].length;
  if (skipped === undefined || todo === undefined) {
    console.error('run-tests: could not read the skipped and todo counts from the test runner');
    process.exitCode = 1;
  } else if (skipped > allowedSkips || todo > 0) {
    console.error(`run-tests: ${skipped - allowedSkips} skipped and ${todo} todo tests; no test may be skipped (BULLPEN-91)`);
    process.exitCode = 1;
  } else if (allowedSkips > 0) {
    console.error(`run-tests: ${allowedSkips} Linux-only tests skipped on ${process.platform}, each with its reason above; npm run test:linux runs them`);
  }
});
