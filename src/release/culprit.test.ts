import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { failedTestFiles, findCulprit } from './culprit.js';
import type { Culprit } from './culprit.js';

const TEST_FILE = 'dist/answer.test.js';
const OUTPUT = `test| \u2716 failing tests:\ntest| test at ${TEST_FILE}:3:1\nself-deploy failed: tests failed`;
const TEST_SOURCE = "import assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\nimport { test } from 'node:test';\ntest('answer', () => assert.equal(readFileSync('answer.txt', 'utf8'), 'right'));\n";
const ENV = { PATH: process.env['PATH'] ?? '', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_NOSYSTEM: '1', HOME: tmpdir() };

function repository(context: TestContext, commits: ReadonlyArray<[string, Record<string, string>]>): { dir: string; shas: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'culprit-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, env: ENV, encoding: 'utf8' }).trim();
  git('init', '--quiet', '-b', 'main');
  const shas = commits.map(([subject, files]) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    git('add', '-A');
    git('commit', '--quiet', '--allow-empty', '-m', subject);
    return git('rev-parse', 'HEAD');
  });
  return { dir, shas };
}

function trace(dir: string, base: string, head: string, output = OUTPUT): Promise<Culprit> {
  return findCulprit({ trustedDir: dir, trustedEnv: ENV, testDir: dir, testEnv: ENV, testUser: undefined, base, head, output, signal: new AbortController().signal, afterCommand: async () => {} });
}

const LIVE: [string, Record<string, string>] = ['live', { 'scripts/compile.mjs': '', [TEST_FILE]: TEST_SOURCE, 'answer.txt': 'right', 'package.json': '{"type":"module"}' }];

test('BULLPEN-678: a test that keeps failing is traced to the ticket whose commit broke it', async (context) => {
  const { dir, shas } = repository(context, [LIVE, ['BULLPEN-1: a', { a: '1' }], ['BULLPEN-2: breaks', { 'answer.txt': 'wrong' }], ['BULLPEN-3: c', { c: '1' }], ['BULLPEN-4: d', { d: '1' }]]);
  assert.deepEqual(await trace(dir, shas[0] ?? '', shas[4] ?? ''), { kind: 'found', commit: shas[2], tickets: ['BULLPEN-2'], files: [TEST_FILE] });
});

test('BULLPEN-678: a break that was fixed and then broken again is traced to the latest break', async (context) => {
  const { dir, shas } = repository(context, [LIVE, ['BULLPEN-1: breaks', { 'answer.txt': 'wrong' }], ['BULLPEN-1: fixes', { 'answer.txt': 'right' }], ['BULLPEN-2: c', { c: '1' }], ['BULLPEN-3: breaks again', { 'answer.txt': 'wrong' }]]);
  assert.deepEqual(await trace(dir, shas[0] ?? '', shas[4] ?? ''), { kind: 'found', commit: shas[4], tickets: ['BULLPEN-3'], files: [TEST_FILE] });
});

test('BULLPEN-678: nothing is blamed when the rerun passes, the live version fails too, or the commit names no ticket', async (context) => {
  const cases: Array<[string, ReadonlyArray<[string, Record<string, string>]>, string]> = [
    ['flaky', [LIVE, ['BULLPEN-1: a', { a: '1' }]], 'flaky'],
    ['already broken live', [['live', { ...LIVE[1], 'answer.txt': 'wrong' }], ['BULLPEN-1: a', { a: '1' }]], 'unknown'],
    ['no ticket', [LIVE, ['chore: breaks', { 'answer.txt': 'wrong' }]], 'unknown'],
  ];
  for (const [name, commits, kind] of cases) {
    const { dir, shas } = repository(context, commits);
    assert.equal((await trace(dir, shas[0] ?? '', shas.at(-1) ?? '')).kind, kind, name);
  }
});

test('BULLPEN-678: the test user is swept after every command, also when the search gives up', async (context) => {
  const { dir, shas } = repository(context, [LIVE, ['BULLPEN-1: a', { a: '1' }]]);
  let sweeps = 0;
  const broken = { trustedDir: dir, trustedEnv: ENV, testDir: dir, testEnv: ENV, testUser: undefined, base: shas[0] ?? '', head: 'nothing', output: OUTPUT, signal: new AbortController().signal, afterCommand: async () => { sweeps += 1; } };
  writeFileSync(join(dir, 'scripts/compile.mjs'), 'process.exit(1)');
  assert.equal((await findCulprit(broken)).kind, 'unknown');
  assert.equal(sweeps, 1);
});

test('BULLPEN-678: only test files inside dist are rerun, and output naming none is not traced', async () => {
  assert.deepEqual(failedTestFiles('test| test at dist/a.test.js:1:2\ntest| test at dist/../x.test.js:1:2\ntest| test at /etc/x.test.js:1:2\ntest at dist/b.test.js:1:2'), ['dist/a.test.js']);
  assert.deepEqual(await trace('/nowhere', 'a', 'b', 'self-deploy failed: tests failed'), { kind: 'unknown', why: '0 test files failed' });
});
