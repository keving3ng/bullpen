#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SUITES = [
  { name: 'mac (npm test)', command: 'npm', args: ['test'], env: { BULLPEN_REQUIRE_BASELINE_COMPARE: '1' } },
  { name: 'linux (npm run test:linux)', command: 'npm', args: ['run', 'test:linux'] },
];
const MS_PER_SECOND = 1000;

function outcomeOf(code, signal) {
  if (code === 0) return 'passed';
  return signal === null ? `FAILED (exit ${code})` : `FAILED (${signal})`;
}

function runSuite({ name, command, args, env = {} }) {
  const startedAt = Date.now();
  return new Promise((done) => {
    const chunks = [];
    const finish = (passed, outcome) => {
      const seconds = Math.round((Date.now() - startedAt) / MS_PER_SECOND);
      done({ name, passed, outcome, seconds, output: chunks.join('') });
    };
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', (text) => chunks.push(text));
    }
    child.on('error', (error) => finish(false, `FAILED (could not start: ${error.message})`));
    child.on('close', (code, signal) => finish(code === 0, outcomeOf(code, signal)));
  });
}

export async function runSuites(suites, write) {
  write(`test-all: running ${suites.map((suite) => suite.name).join(' and ')} side by side; each prints when it ends\n`);
  const results = await Promise.all(
    suites.map(async (suite) => {
      const result = await runSuite(suite);
      write(`\n===== ${result.name}: ${result.outcome} in ${result.seconds}s =====\n${result.output}`);
      return result;
    }),
  );
  write('\n===== test-all =====\n');
  for (const { name, outcome, seconds } of results) write(`${name}: ${outcome} in ${seconds}s\n`);
  return results.every((result) => result.passed);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const passed = await runSuites(SUITES, (text) => process.stdout.write(text));
  process.exitCode = passed ? 0 : 1;
}
