#!/usr/bin/env node
// BULLPEN-91: runs the suite and fails when any test is skipped or marked todo. Directive #32 lets Kevin's own small
// test changes start without a tap but never skip tests; a text check of the diff cannot see a skip through a computed
// name (`test['sk' + 'ip']`), so the runner's own count decides. `.only` needs --test-only, which is never passed.
import { spawn } from 'node:child_process';

const args = ['--disable-warning=ExperimentalWarning', '--test', '--test-reporter=spec', ...process.argv.slice(2)];
const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
let tail = '';
// Off Linux the /proc tests skip themselves with a reason starting "Linux only:" (BULLPEN-128). Those are the only
// skips allowed, and only off Linux: on Linux (CI, Jonas) they run, so any skip there still fails the suite.
const PLATFORM_SKIP = /^\s*﹣ .* # Linux only: /u;
let platformSkips = 0;
let partialLine = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (text) => {
  process.stdout.write(text);
  tail = (tail + text).slice(-4096);
  const lines = (partialLine + text).split('\n');
  partialLine = lines.pop() ?? '';
  platformSkips += lines.filter((line) => PLATFORM_SKIP.test(line)).length;
});
child.on('close', (code, signal) => {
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
  } else if (skipped - (process.platform === 'linux' ? 0 : platformSkips) > 0 || todo > 0) {
    console.error(`run-tests: ${skipped} skipped and ${todo} todo tests; no test may be skipped (BULLPEN-91)`);
    process.exitCode = 1;
  }
});
