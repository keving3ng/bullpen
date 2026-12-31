import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rootTestProblems } from './root-tests.mjs';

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
const NAME = /^\s*(?:test|it)(?:\.only|\.skip)?\(\s*(['"])((?:\\.|(?!\1).)*)\1/gm;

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
const rootProblems = rootTestProblems(root, files.map((file) => relative(root, file)));

if (problems.length > 0) {
  console.error('check-tests: the test suite breaks the Testing rules in AGENTS.md:');
  for (const p of problems) console.error(`  - ${p}`);
  console.error('Merge the repeated test into the one that already asserts its outcome, or give it a name for what it adds.');
}
if (rootProblems.length > 0) {
  console.error('check-tests: the list of tests the build also runs as root is wrong:');
  for (const p of rootProblems) console.error(`  - ${p}`);
}
if (problems.length > 0 || rootProblems.length > 0) process.exit(1);
console.log(`check-tests: ${files.length} files, ${tests} named tests, ${lines} lines`);
