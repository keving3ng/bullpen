import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { ESLint, Linter } from 'eslint';
import type { Linter as LinterTypes } from 'eslint';

const RULE = 'no-restricted-syntax';

test('BULLPEN-775: lint reports a git log bound written outside the bounded helper', async () => {
  const eslint = new ESLint({ cwd: resolve(import.meta.dirname, '..') });
  const ruleFor = async (file: string): Promise<LinterTypes.RuleEntry | undefined> => ((await eslint.calculateConfigForFile(file)) as { rules: Record<string, LinterTypes.RuleEntry> }).rules[RULE];
  const entry = await ruleFor('src/release/new.ts');
  assert.ok(entry);
  const cases: ReadonlyArray<readonly [string, number]> = [
    ["git(['log', '-n', '50']);", 1],
    ["git(['log', '--max-count=50']);", 1],
    ['git([`--max-count=${limit}`]);', 1],
    ["git(['log', '--oneline']);", 0],
  ];
  for (const [code, reports] of cases) {
    const messages: LinterTypes.LintMessage[] = new Linter().verify(code, [{ rules: { [RULE]: entry } }]);
    assert.deepEqual(messages.map((message) => message.ruleId), Array.from({ length: reports }, () => RULE), code);
  }
  assert.equal(await ruleFor('src/coordinator/git.ts'), undefined);
});
