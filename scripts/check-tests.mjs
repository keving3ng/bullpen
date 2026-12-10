// Cheap guard against test bloat (BULLPEN-68), run by `npm test` before the suite.
// - Fails when two tests in one file have the same name (a restated case, or a copy-paste left behind).
// - Fails when the suite grows past the budget in scripts/test-budget.json. Raising the budget is allowed,
//   but only in the same commit as the tests that need it, after checking them against the Testing rules
//   in AGENTS.md (one test per behaviour, table-driven cases, no trivial tests).
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const budget = JSON.parse(readFileSync(join(root, 'scripts', 'test-budget.json'), 'utf8'));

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

if (files.length > budget.maxFiles) problems.push(`${files.length} test files, budget ${budget.maxFiles}`);
if (lines > budget.maxLines) problems.push(`${lines} test lines, budget ${budget.maxLines}`);

if (problems.length > 0) {
  console.error('check-tests: the test suite breaks the Testing rules in AGENTS.md:');
  for (const p of problems) console.error(`  - ${p}`);
  console.error('Merge or cut tests first. Raise scripts/test-budget.json only for tests that each guard a new behaviour.');
  process.exit(1);
}
console.log(`check-tests: ${files.length} files, ${tests} named tests, ${lines} lines (budget ${budget.maxFiles} files, ${budget.maxLines} lines)`);
