#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtPath } from './built-path.mjs';
import { rootTests } from './root-tests.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

if (process.getuid?.() !== 0) {
  console.error('run-root-tests: not running as root, so the tests that need root would pass without checking anything');
  process.exit(1);
}
const files = rootTests(root).map(builtPath);
console.log(`run-root-tests: ${files.length} test files as root; npm test runs the whole suite as a normal user`);
const args = ['--disable-warning=ExperimentalWarning', join(root, 'scripts', 'run-tests.mjs'), ...files];
const { status, error } = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
if (error !== undefined) console.error(`run-root-tests: could not run the tests: ${error.message}`);
process.exitCode = status ?? 1;
