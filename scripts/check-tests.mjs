// Cheap guard against test bloat (BULLPEN-68), run by `npm test` before the suite.
// Fails when two tests in one file have the same name (a restated case, or a copy-paste left behind).
// BULLPEN-269: there is no total file or line budget any more. Review checks each new test for the behaviour it adds
// (Testing rules in AGENTS.md, docs/test-budget-pilot.md).
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

function testFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...testFiles(path));
    else if (entry.name.endsWith('.test.ts')) out.push(path);
  }
  return out;
}

const files = ['src', 'web'].flatMap((d) => testFiles(join(root, d))).sort();
const problems = [];
let lines = 0;
let tests = 0;
// A test name written as a plain string literal right after test( or it(. Template literals and
// computed names (table-driven cases) are skipped: they are generated, so duplicates show at run time.
const NAME = /^\s*(?:test|it)(?:\.only|\.skip)?\(\s*(['"])((?:\\.|(?!\1).)*)\1/gm;

// Each name that appears again after its first use, once per repeat.
function duplicates(names) {
  const seen = new Set();
  const repeated = [];
  for (const name of names) {
    if (seen.has(name)) repeated.push(name);
    seen.add(name);
  }
  return repeated;
}

for (const file of files) {
  const text = readFileSync(file, 'utf8');
  lines += text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  const names = [...text.matchAll(NAME)].map((m) => m[2]);
  tests += names.length;
  for (const name of duplicates(names)) problems.push(`${relative(root, file)}: duplicate test name ${JSON.stringify(name)}`);
}

if (problems.length > 0) {
  console.error('check-tests: the test suite breaks the Testing rules in AGENTS.md:');
  for (const p of problems) console.error(`  - ${p}`);
  console.error('Merge the repeated test into the one that already asserts its outcome, or give it a name for what it adds.');
  process.exit(1);
}
console.log(`check-tests: ${files.length} files, ${tests} named tests, ${lines} lines`);
