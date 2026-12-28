#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectTests } from './affected-tests.mjs';

const BASE_BRANCH = 'origin/main';
const STILL_TO_RUN = 'Full lint, knip and tests still run with npm test: run it before pushing.';
const root = fileURLToPath(new URL('..', import.meta.url));

function git(...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`test:affected: git ${args[0]} failed: ${result.stderr}`, { cause: result.error });
  return result.stdout;
}

function changedFiles() {
  const base = git('merge-base', BASE_BRANCH, 'HEAD').trim();
  const fields = git('diff', '--name-status', '--no-renames', '-z', base).split('\0');
  const changes = [];
  for (let index = 0; index + 1 < fields.length; index += 2) changes.push({ status: fields[index], path: fields[index + 1] });
  const untracked = git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean);
  return [...changes, ...untracked.map((path) => ({ status: 'A', path }))];
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (result.status === 0) return;
  if (result.error) console.error(`test:affected: could not run ${command}: ${result.error.message}`);
  process.exit(result.status ?? 1);
}

function builtPath(test) {
  const built = test.replace(/\.ts$/u, '.js');
  return built.startsWith('web/') ? built.replace(/^web\//u, 'dist/web-test/') : built.replace(/^src\//u, 'dist/');
}

function runSelected(changes, tests) {
  console.log(`test:affected: ${tests.length} test files for ${changes.length} changed files`);
  for (const test of tests) console.log(`  ${test.path}: ${test.reason}`);
  const changedSources = changes.map((change) => change.path).filter((path) => path.endsWith('.ts'));
  run(process.execPath, ['scripts/check-tests.mjs']);
  run('npm', ['run', 'build']);
  run(process.execPath, [join('node_modules', 'typescript', 'bin', 'tsc'), '-p', 'web/tsconfig.test.json']);
  run(process.execPath, ['scripts/lint.mjs', ...changedSources]);
  run(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/run-tests.mjs', ...tests.map((test) => builtPath(test.path))]);
  console.log(`test:affected: passed. ${STILL_TO_RUN}`);
}

const changes = changedFiles();
const { fullReason, tests } = selectTests(root, changes);
if (fullReason !== undefined) {
  console.log(`test:affected: running the full suite (npm test) because ${fullReason}`);
  run('npm', ['test']);
} else if (tests.length === 0) {
  console.log(`test:affected: no tests to run; ${changes.length} changed files, none that a test can read. ${STILL_TO_RUN}`);
} else {
  runSelected(changes, tests);
}
