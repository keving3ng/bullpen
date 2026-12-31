import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = fileURLToPath(new URL('../scripts', import.meta.url));
const UID_CALL = ['get', 'uid'].join('');

interface CheckResult {
  status: number | null;
  output: string;
}

function runCheckOn(sources: ReadonlyArray<readonly [string, string]>, rootTests: readonly string[] = []): CheckResult {
  const root = mkdtempSync(join(tmpdir(), 'check-tests-'));
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'web'));
  for (const script of ['check-tests.mjs', 'root-tests.mjs']) copyFileSync(join(SCRIPTS, script), join(root, 'scripts', script));
  writeFileSync(join(root, 'scripts', 'root-tests.json'), JSON.stringify(rootTests));
  for (const [name, text] of sources) writeFileSync(join(root, 'src', name), text);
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

test('BULLPEN-829: a test that depends on the user it runs as must be on the list the build also runs as root, and the list names only tests', () => {
  const asks = `export const uid = process.${UID_CALL}?.();\n`;
  const cases: [string, [string, string][], string[], RegExp | undefined][] = [
    ['asks itself', [['a.test.ts', asks]], [], /src\/a\.test\.ts: src\/a\.test\.ts asks which user/],
    ['asks through a test helper', [['a.test.ts', "import { uid } from './b.test.js';\n"], ['b.test.ts', asks]], ['src/b.test.ts'], /src\/a\.test\.ts: src\/b\.test\.ts asks which user/],
    ['tests a module that asks', [['a.test.ts', "import {\n  uid,\n} from './b.js';\n"], ['b.ts', asks]], [], /src\/a\.test\.ts: src\/b\.ts asks which user/],
    ['loads such a module on demand', [['a.test.ts', "await import('./b.js');\n"], ['b.ts', asks]], [], /src\/a\.test\.ts: src\/b\.ts asks which user/],
    ['only uses its types', [['a.test.ts', "import type { Uid } from './b.js';\n"], ['b.ts', asks]], [], undefined],
    ['listed', [['a.test.ts', asks]], ['src/a.test.ts'], undefined],
    ['listed but gone', [['a.test.ts', '']], ['src/gone.test.ts'], /src\/gone\.test\.ts: in scripts\/root-tests\.json but not a test file/],
  ];
  for (const [name, sources, listed, problem] of cases) {
    const result = runCheckOn(sources, listed);
    assert.equal(result.status, problem === undefined ? 0 : 1, `${name}: ${result.output}`);
    if (problem !== undefined) assert.match(result.output, problem, name);
  }
});

test('BULLPEN-829: the root part of the build fails when it does not run as root', () => {
  const asUser = `data:text/javascript,process.${UID_CALL}=()=>1000`;
  const run = spawnSync(process.execPath, [`--import=${asUser}`, join(SCRIPTS, 'run-root-tests.mjs')], { encoding: 'utf8' });
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /not running as root/);
});
