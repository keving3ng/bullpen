import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const RULE = 'bullpen/no-comment';
const FILE_COMMENTS = new URL('../scripts/file-comments.mjs', import.meta.url).href;

test('BULLPEN-225: the lint rule fails a commented file, even one that disables it, and passes a clean one', async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const cases: ReadonlyArray<readonly [string, number]> = [
    ['export const a = 1;\n', 0],
    ['#!/usr/bin/env node\nexport const a = 1;\n', 0],
    ["export const a = '// text';\n", 0],
    ['// easier this way\nexport const a = 1;\n', 1],
    ['/** Docs. */\nexport const a = 1;\n', 1],
    ['export const a = 1; // BULLPEN-1: with a ticket\n', 1],
    ['/* eslint-disable */\nexport const a = 1;\n', 1],
    ['export const a = 1; // eslint-disable-line bullpen/no-comment\n', 1],
  ];
  for (const [text, expected] of cases) {
    const [result] = await eslint.lintText(text, { filePath: 'scripts/sample.mjs' });
    assert.equal(result?.messages.filter((message) => message.ruleId === RULE).length, expected, text);
  }
});

test('BULLPEN-225: the no-comment rule covers source, tests, the web UI, scripts and test fixtures', async () => {
  const eslint = new ESLint({ cwd: ROOT });
  for (const file of ['src/a.ts', 'src/a.test.ts', 'web/a.ts', 'scripts/a.mjs', 'test/fixtures/a.mjs', 'eslint.config.mjs']) {
    const config = (await eslint.calculateConfigForFile(file)) as { rules: Record<string, readonly unknown[]> };
    assert.equal(config.rules[RULE]?.[0], 2, file);
  }
});

test('BULLPEN-225: comments in the Dockerfile, YAML, shell, ignore files and markup are found, a shebang or quoted # is not', async () => {
  const { commentLines } = (await import(FILE_COMMENTS)) as { commentLines: (file: string, text: string) => number[] };
  const cases: ReadonlyArray<readonly [string, string, number[]]> = [
    ['Dockerfile', '# why\nFROM node:24\nRUN a \\\n # note\n && b\n', [1, 4]],
    ['.gitignore', 'dist/\n# local\n', [2]],
    ['.github/workflows/test.yml', "on: push # each push\nname: 'a # b'\ncolor: x#y\nrun: test \"$(id -u)\" != 0\n", [1]],
    ['.github/workflows/test.yml', "name: it's here # note\n", [1]],
    ['run.sh', '#!/bin/sh\necho "# no"\necho a # yes\n', [3]],
    ['web/styles.css', 'a { color: red; }\n/* why */\n', [2]],
    ['web/index.html', '<p>#1</p>\n<!-- why -->\n', [2]],
    ['docs/a.md', '# Title\n', []],
  ];
  for (const [file, text, expected] of cases) assert.deepEqual(commentLines(file, text), expected, `${file}: ${text}`);
});
