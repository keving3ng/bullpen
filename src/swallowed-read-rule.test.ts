import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Linter } from 'eslint';
import type { Rule } from 'eslint';
import tseslint from 'typescript-eslint';

const REPO = resolve(import.meta.dirname, '..');
const RULE_ID = 'bullpen/no-swallowed-read';
const HIDDEN_RULE_ID = 'bullpen/no-hidden-swallowed-read';
const GIT_IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid'];
const SWALLOW = 'export async function f(read) { return read().catch(() => undefined); }\n';

interface SwallowRules {
  swallowedRead: Rule.RuleModule;
  hiddenSwallowedRead: Rule.RuleModule;
}

async function loadRules(): Promise<SwallowRules> {
  return (await import(pathToFileURL(join(REPO, 'scripts/swallowed-read-rule.mjs')).href)) as SwallowRules;
}

async function loadRule(): Promise<Rule.RuleModule> {
  return (await loadRules()).swallowedRead;
}

function lintRepoCopy(root: string, env: NodeJS.ProcessEnv = {}): Promise<{ status: number | null; output: string }> {
  return new Promise((done, failed) => {
    const run = spawn(process.execPath, [join(root, 'scripts', 'lint.mjs'), 'src/a.mjs'], { cwd: root, env: { ...process.env, BULLPEN_REQUIRE_BASELINE_COMPARE: '', ...env } });
    let output = '';
    for (const stream of [run.stdout, run.stderr]) stream.setEncoding('utf8').on('data', (text: string) => { output += text; });
    run.on('error', failed);
    run.on('close', (status) => done({ status, output }));
  });
}

function writeRepoCopy(root: string): void {
  cpSync(join(REPO, 'scripts'), join(root, 'scripts'), { recursive: true });
  symlinkSync(join(REPO, 'node_modules'), join(root, 'node_modules'));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'eslint.config.mjs'), `import { swallowedRead } from './scripts/swallowed-read-rule.mjs';
export default [{ plugins: { bullpen: { rules: { 'no-swallowed-read': swallowedRead } } }, rules: { '${RULE_ID}': 'error' } }];
`);
}

function writeSites(root: string, names: string[], allowed: Record<string, number>): void {
  writeFileSync(join(root, 'src', 'a.mjs'), `export const b = 1;\n${names.map((name) => SWALLOW.replace('function f', `function ${name}`)).join('')}`);
  writeFileSync(join(root, 'scripts', 'lint-baseline.json'), JSON.stringify({ [RULE_ID]: { ticket: 'BULLPEN-760', files: { 'src/a.mjs': allowed } } }));
}

function git(root: string, args: string[]): void {
  const run = spawnSync('git', [...GIT_IDENTITY, ...args], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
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

test('BULLPEN-774: a failure that leaves as a default by one of the five quieter shapes is reported', async () => {
  const rules = await loadRules();
  const plugins = { bullpen: { rules: { 'no-swallowed-read': rules.swallowedRead, 'no-hidden-swallowed-read': rules.hiddenSwallowedRead } } };
  const cases: Array<[string, number]> = [
    ['function f() { try { return a(); } catch (e) { if (minor(e)) return []; throw e; } }', 1],
    ['function f() { try { return a(); } catch (e) { if (e.status === 404) return undefined; throw e; } }', 0],
    ['function f() { try { return a(); } catch (e) { if (isNotFoundError(e)) return []; throw e; } }', 0],
    ['function f(): Promise<string | undefined> { try { return a(); } catch (e) { log(e); return; } }', 1],
    ['function f() { try { return a(); } catch (e) { log(e); return; } }', 1],
    ['function f(): void { try { a(); } catch (e) { log(e); return; } }', 0],
    ['function f() { try { a(); } catch (e) { log(e); return; } }', 0],
    ['function f(r) { return r.read ? r.value : []; }', 1],
    ['function f(r) { if (!r.read) return []; return r.value; }', 1],
    ['function f(r) { if (r.read) return r.value; return undefined; }', 1],
    ["function f(r) { if (!r.read) return 'unread'; return r.value; }", 0],
    ['withTimeoutFallback(read(), 5, []);', 1],
    ['withTimeoutFallback(read(), 5, UNREAD);', 0],
    ['z.array(z.string()).catch([]);', 1],
    ['a().catch(handle);', 0],
    ['a().catch((e) => { if (minor(e)) return []; throw e; });', 1],
    ['a().then(b, (e) => { if (minor(e)) return []; throw e; });', 1],
    ['a().catch((e) => { if (e.status === 404) return undefined; throw e; });', 0],
    ['a().catch((e) => { if (minor(e)) return; return tell(e); });', 1],
    ['a().catch((e) => { log(e); return; });', 0],
  ];
  for (const [code, expected] of cases) {
    const messages = new Linter().verify(code, [{ languageOptions: { parser: tseslint.parser }, plugins, rules: { [HIDDEN_RULE_ID]: 'error' } }]);
    assert.deepEqual(messages.map((message) => message.ruleId), Array<string>(expected).fill(HIDDEN_RULE_ID), code);
  }
});

test('BULLPEN-760: swallowed reads are allowed by function and may only shrink: one more, or one moved to another function, fails lint, and one fewer must lower the allowance', async () => {
  const root = mkdtempSync(join(tmpdir(), 'swallow-count-'));
  try {
    writeRepoCopy(root);
    const cases: Array<[string[], number, RegExp]> = [
      [['f0'], 0, /1 baselined violations left/],
      [['f0', 'f1'], 1, /new violations[\s\S]*in f1[\s\S]*may only shrink/],
      [['g0'], 1, /new violations[\s\S]*in g0[\s\S]*src\/a\.mjs {2}f0: 1 -> 0/],
      [[], 1, /src\/a\.mjs {2}f0: 1 -> 0/],
    ];
    for (const [names, status, output] of cases) {
      writeSites(root, names, { f0: 1 });
      const run = await lintRepoCopy(root);
      assert.equal(run.status, status, `${names.join()}: ${run.output}`);
      assert.match(run.output, output, names.join());
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('BULLPEN-774: a missing history is said, and fails only when the comparison is required', async () => {
  const root = mkdtempSync(join(tmpdir(), 'swallow-unread-'));
  try {
    writeRepoCopy(root);
    writeSites(root, ['f0'], { f0: 1 });
    const unrequired = await lintRepoCopy(root);
    assert.match(unrequired.output, /allowance not compared: no history/);
    assert.equal(unrequired.status, 0);
    assert.equal((await lintRepoCopy(root, { BULLPEN_REQUIRE_BASELINE_COMPARE: '1' })).status, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('BULLPEN-774: an allowance raised in the same commit as the new swallow fails against origin/main', async () => {
  const root = mkdtempSync(join(tmpdir(), 'swallow-base-'));
  try {
    writeRepoCopy(root);
    writeSites(root, ['f0'], { f0: 1 });
    git(root, ['init', '-q']);
    git(root, ['add', 'src', 'scripts/lint-baseline.json']);
    git(root, ['commit', '-q', '-m', 'base']);
    git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    const compared = { BULLPEN_REQUIRE_BASELINE_COMPARE: '1' };
    assert.equal((await lintRepoCopy(root, compared)).status, 0, 'unchanged allowance');
    const cases: Array<[string[], Record<string, number>, RegExp]> = [
      [['f0', 'f1'], { f0: 1, f1: 1 }, /allows more than it does on origin\/main[\s\S]*f1: 0 -> 1/],
      [['f0', 'f0'], { f0: 2 }, /f0: 1 -> 2/],
      [['g0'], { g0: 1 }, /g0: 0 -> 1/],
    ];
    for (const [names, allowed, output] of cases) {
      writeSites(root, names, allowed);
      const run = await lintRepoCopy(root);
      assert.equal(run.status, 1, `${names.join()}: ${run.output}`);
      assert.match(run.output, output, names.join());
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('BULLPEN-760: the repo lints its own source for swallowed reads', async () => {
  const { ESLint } = await import('eslint');
  const config = (await new ESLint({ cwd: REPO }).calculateConfigForFile(join(REPO, 'src/release/job.ts'))) as { rules: Record<string, unknown[]> };
  assert.equal(config.rules[RULE_ID]?.[0], 2);
  assert.equal(config.rules[HIDDEN_RULE_ID]?.[0], 2);
  const web = (await new ESLint({ cwd: REPO }).calculateConfigForFile(join(REPO, 'web/app.ts'))) as { rules: Record<string, unknown[]> };
  assert.deepEqual([web.rules[RULE_ID]?.[0], web.rules[HIDDEN_RULE_ID]?.[0]], [2, 2]);
});
