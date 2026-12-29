import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Linter } from 'eslint';
import type { Rule } from 'eslint';

const REPO = resolve(import.meta.dirname, '..');
const RULE_ID = 'bullpen/no-swallowed-read';
const SWALLOW = 'export async function f(read) { return read().catch(() => undefined); }\n';

async function loadRule(): Promise<Rule.RuleModule> {
  const loaded = (await import(pathToFileURL(join(REPO, 'scripts/swallowed-read-rule.mjs')).href)) as { swallowedRead: Rule.RuleModule };
  return loaded.swallowedRead;
}

test('BULLPEN-760: a catch that answers a failure with an empty value is reported; one that rethrows, tells or names the failure is not', async () => {
  const plugins = { bullpen: { rules: { 'no-swallowed-read': await loadRule() } } };
  const cases: Array<[string, number]> = [
    ['try { a(); } catch {}', 1],
    ['function f() { try { return a(); } catch { return undefined; } }', 1],
    ['function f() { try { return a(); } catch (error) { log(error); return false; } }', 1],
    ['function f() { try { return a(); } catch (error) { if (b) { return []; } log(error); } }', 1],
    ['a().catch(() => undefined);', 1],
    ['a().catch(() => {});', 1],
    ['a().then(b, () => null);', 1],
    ['function f() { try { return a(); } catch (error) { return { read: false, error }; } }', 0],
    ["function f() { try { return a(); } catch { return 'unread'; } }", 0],
    ['function f() { try { return a(); } catch (error) { if (error.status === 404) return undefined; throw error; } }', 0],
    ['try { a(); } catch (error) { log(error); }', 0],
    ['a().catch((error) => log(error));', 0],
    ['a().then(() => undefined);', 0],
  ];
  for (const [code, expected] of cases) {
    const messages = new Linter().verify(code, [{ plugins, rules: { [RULE_ID]: 'error' } }]);
    assert.deepEqual(messages.map((message) => message.ruleId), Array<string>(expected).fill(RULE_ID), code);
  }
});

test('BULLPEN-760: the count of swallowed reads may only shrink: one more fails lint, and one fewer must lower the baseline', () => {
  const root = mkdtempSync(join(tmpdir(), 'swallow-count-'));
  try {
    cpSync(join(REPO, 'scripts'), join(root, 'scripts'), { recursive: true });
    symlinkSync(join(REPO, 'node_modules'), join(root, 'node_modules'));
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'eslint.config.mjs'), `import { swallowedRead } from './scripts/swallowed-read-rule.mjs';
export default [{ plugins: { bullpen: { rules: { 'no-swallowed-read': swallowedRead } } }, rules: { '${RULE_ID}': 'error' } }];
`);
    writeFileSync(join(root, 'scripts', 'lint-baseline.json'), JSON.stringify({ [RULE_ID]: { ticket: 'BULLPEN-760', files: { 'src/a.mjs': 1 } } }));
    const cases: Array<[number, number, RegExp]> = [
      [1, 0, /1 baselined violations left/],
      [2, 1, /new violations[\s\S]*may only shrink/],
      [0, 1, /src\/a\.mjs: 1 -> 0/],
    ];
    for (const [sites, status, output] of cases) {
      writeFileSync(join(root, 'src', 'a.mjs'), `export const b = 1;\n${Array.from({ length: sites }, (_, index) => SWALLOW.replace('function f', `function f${index}`)).join('')}`);
      const run = spawnSync(process.execPath, [join(root, 'scripts', 'lint.mjs'), 'src/a.mjs'], { cwd: root, encoding: 'utf8' });
      assert.equal(run.status, status, `${sites} sites: ${run.stdout}${run.stderr}`);
      assert.match(`${run.stdout}${run.stderr}`, output, `${sites} sites`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('BULLPEN-760: the repo lints its own source for swallowed reads', async () => {
  const { ESLint } = await import('eslint');
  const config = (await new ESLint({ cwd: REPO }).calculateConfigForFile(join(REPO, 'src/release/job.ts'))) as { rules: Record<string, unknown[]> };
  assert.equal(config.rules[RULE_ID]?.[0], 2);
});
