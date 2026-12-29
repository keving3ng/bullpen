import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RUNNER = fileURLToPath(new URL('../scripts/run-tests.mjs', import.meta.url));
const LINUX_ONLY = new URL('./linux-only.js', import.meta.url).href;

function runOn(platform: string, options: string): { status: number | null; output: string } {
  const dir = mkdtempSync(join(tmpdir(), 'run-tests-'));
  const text = `import { test } from 'node:test';\nimport { linuxOnly } from '${LINUX_ONLY}';\ntest('sample', ${options}, () => {});\ntest('plain', () => {});\n`;
  for (const name of ['a.test.js', 'b.linux.test.js']) writeFileSync(join(dir, name), text);
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  const platformModule = join(dir, 'platform.mjs');
  writeFileSync(platformModule, `Object.defineProperty(process, 'platform', { value: '${platform}' });\n`);
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const run = spawnSync(process.execPath, [RUNNER, join(dir, '*.test.js')], { encoding: 'utf8', env: { ...env, NODE_OPTIONS: `--import=${platformModule}` } });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

test('BULLPEN-207: only a Linux-only test may be skipped, only off Linux, and the skip prints its reason; any other skip fails the run', () => {
  const cases: [string, string, number, RegExp][] = [
    ['darwin', "linuxOnly('needs /proc')", 0, /sample .*# Linux only: needs \/proc/],
    ['linux', "linuxOnly('needs /proc')", 0, /ℹ skipped 0/],
    ['darwin', '{ skip: true }', 1, /no test may be skipped \(BULLPEN-91\)/],
    ['linux', "{ skip: 'Linux only: pretend' }", 1, /no test may be skipped \(BULLPEN-91\)/],
    ['darwin', '{ todo: true }', 1, /1 todo tests/],
  ];
  for (const [platform, options, status, shown] of cases) {
    const result = runOn(platform, options);
    const name = `${options} on ${platform}`;
    assert.equal(result.status, status, `${name}: ${result.output}`);
    assert.match(result.output, shown, name);
  }
});

test('BULLPEN-689: what the tests leave in the temp folder is gone after the run, so it stays out of the image layer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-tests-'));
  const record = join(dir, 'left-behind');
  const text = [
    "import { test } from 'node:test';",
    "import { mkdtempSync, writeFileSync } from 'node:fs';",
    "import { tmpdir } from 'node:os';",
    "test('leaves a folder', () => {",
    `  writeFileSync(${JSON.stringify(record)}, mkdtempSync(tmpdir() + '/kept-'));`,
    '});',
  ].join('\n');
  for (const name of ['a.test.js', 'b.linux.test.js']) writeFileSync(join(dir, name), text);
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const run = spawnSync(process.execPath, [RUNNER, join(dir, '*.test.js')], { encoding: 'utf8', env });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.equal(existsSync(readFileSync(record, 'utf8')), false);
});

test('BULLPEN-786: a test run that dies says how it ended and which file was still running', () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-tests-'));
  const hanging = "import { test } from 'node:test';\ntest('kills the runner', async () => {\n  await new Promise((resolve) => setTimeout(resolve, 1000));\n  process.kill(process.ppid, 'SIGKILL');\n});\n";
  writeFileSync(join(dir, 'a.test.js'), hanging);
  writeFileSync(join(dir, 'b.linux.test.js'), "import { test } from 'node:test';\ntest('quick', () => {});\n");
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const run = spawnSync(process.execPath, [RUNNER, join(dir, '*.test.js')], { encoding: 'utf8', env });
  const ended = /^run-tests: ended: \{"code":null,"signal":"SIGKILL","running":\[[^\]]*a\.test\.js"/m;
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, ended);
});
