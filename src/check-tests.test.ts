import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHECK_SCRIPT = fileURLToPath(new URL('../scripts/check-tests.mjs', import.meta.url));

interface CheckResult {
  status: number | null;
  output: string;
}

// Runs a copy of scripts/check-tests.mjs over a throwaway suite: the script checks the tree one level above itself.
function runCheckOn(testFiles: ReadonlyArray<readonly [string, string]>): CheckResult {
  const root = mkdtempSync(join(tmpdir(), 'check-tests-'));
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'web'));
  copyFileSync(CHECK_SCRIPT, join(root, 'scripts', 'check-tests.mjs'));
  for (const [name, text] of testFiles) writeFileSync(join(root, 'src', name), text);
  const run = spawnSync(process.execPath, [join(root, 'scripts', 'check-tests.mjs')], { encoding: 'utf8' });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

test('BULLPEN-269: check-tests still fails a file with a repeated test name', () => {
  const result = runCheckOn([['a.test.ts', "test('same name', () => {});\ntest('same name', () => {});\n"]]);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /a\.test\.ts: duplicate test name "same name"/);
});

test('BULLPEN-269: check-tests no longer fails a suite on its total file or line count', () => {
  const fileCount = 200;
  const fillerLines = '// filler\n'.repeat(250);
  const files = Array.from({ length: fileCount }, (_, i) => [`t${i}.test.ts`, `test('case ${i}', () => {});\n${fillerLines}`] as const);
  const result = runCheckOn(files);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /check-tests: 200 files, 200 named tests/);
});
