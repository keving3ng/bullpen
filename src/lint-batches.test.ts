import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ESLint } from 'eslint';

interface LintResult {
  filePath: string;
  messages: ReadonlyArray<{ ruleId: string | null; line: number }>;
}
interface SpawnOutcome {
  status: number | null;
  signal: string | null;
  stdout: string;
}
type Spawn = (command: string, args: string[]) => SpawnOutcome;
interface LintBatchesModule {
  lintInBatches(root: string, targets: string[], spawn?: Spawn): Promise<LintResult[]>;
}

const FILE_COUNT = 13;
const url = pathToFileURL(resolve(import.meta.dirname, '../scripts/lint-batches.mjs')).href;
const loadLintBatches = async (): Promise<LintBatchesModule> => (await import(url)) as LintBatchesModule;

function project(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'lint-batches-')));
  symlinkSync(resolve(import.meta.dirname, '../node_modules'), join(root, 'node_modules'));
  writeFileSync(join(root, 'eslint.config.mjs'), "export default [{ rules: { 'no-var': 'error' } }];\n");
  mkdirSync(join(root, 'src', 'nested'), { recursive: true });
  for (let index = 0; index < FILE_COUNT; index += 1) {
    const folder = index % 2 === 0 ? 'src' : join('src', 'nested');
    writeFileSync(join(root, folder, `file${index}.mjs`), 'var a = 1;\n');
  }
  writeFileSync(join(root, 'src', 'notes.md'), 'var a = 1;\n');
  return root;
}

const summary = (results: LintResult[]): string[] =>
  results.map(({ filePath, messages }) => `${filePath} ${messages.map((m) => `${m.ruleId}:${m.line}`).join(',')}`);

test('batched lint reports the same files and findings, in the same order, as one ESLint run', async (t) => {
  const root = project();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { lintInBatches } = await loadLintBatches();
  const whole = await new ESLint({ cwd: root }).lintFiles(['src']);
  const batched = await lintInBatches(root, ['src']);
  assert.equal(batched.length, FILE_COUNT);
  assert.deepEqual(summary(batched), summary(whole));
});

test('lint runs batches one after another in capped child processes, and a crashed batch fails it', async (t) => {
  const root = project();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { lintInBatches } = await loadLintBatches();
  const heapFlags: Array<string | undefined> = [];
  await lintInBatches(root, ['src'], (_command, args) => {
    heapFlags.push(args[0]);
    return { status: 0, signal: null, stdout: JSON.stringify(args.slice(2).map((filePath) => ({ filePath, messages: [] }))) };
  });
  assert.ok(heapFlags.length > 1);
  assert.deepEqual(new Set(heapFlags), new Set(['--max-old-space-size=1024']));
  const crashes: Array<[SpawnOutcome, RegExp]> = [
    [{ status: null, signal: 'SIGKILL', stdout: '' }, /batch crashed \(SIGKILL\)/],
    [{ status: 134, signal: null, stdout: '' }, /batch crashed \(exit 134\)/],
  ];
  for (const [outcome, message] of crashes) await assert.rejects(lintInBatches(root, ['src'], () => outcome), message);
  await assert.rejects(lintInBatches(root, ['src'], () => ({ status: 0, signal: null, stdout: '[]' })), /did not report/);
});

test('a symbolic link in a lint target fails lint instead of being skipped', async (t) => {
  const root = project();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'hidden'));
  writeFileSync(join(root, 'hidden', 'evil.mjs'), 'var a = 1;\n');
  const { lintInBatches } = await loadLintBatches();
  for (const target of [join('..', 'hidden', 'evil.mjs'), join('..', 'hidden')]) {
    const link = join(root, 'src', 'linked.mjs');
    symlinkSync(target, link);
    await assert.rejects(lintInBatches(root, ['src']), /symbolic links are not allowed/);
    rmSync(link);
  }
});
