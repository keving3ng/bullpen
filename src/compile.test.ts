import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

interface Project {
  config: string;
  buildInfo: string;
  emits: { sourceDir: string; outDir: string; otherOutDirs: string[] };
}
type Spawn = (command: string, args: string[]) => { status: number | null };
interface CompileModule {
  typeCheck(root: string, project: Project, incremental: boolean, spawn?: Spawn): number | null;
}

const url = pathToFileURL(resolve(import.meta.dirname, '../scripts/compile.mjs')).href;
const PROJECT: Project = {
  config: 'tsconfig.json',
  buildInfo: 'dist/.tsbuildinfo',
  emits: { sourceDir: 'src', outDir: 'dist', otherOutDirs: ['dist/web/assets'] },
};
const source = (value: number): string => `export const value = ${value};\n`;

function compiledProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'compile-'));
  const options = { target: 'ES2022', module: 'ES2022', rootDir: 'src', outDir: 'dist', types: [] };
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: options, include: ['src'] }));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'dist', 'web', 'assets'), { recursive: true });
  writeFileSync(join(root, 'dist', 'web', 'assets', 'app.js'), '');
  writeFileSync(join(root, 'src', 'kept.ts'), source(1));
  writeFileSync(join(root, 'src', 'other.ts'), source(1));
  return root;
}

test('BULLPEN-689: an incremental build leaves dist matching the sources, whatever changed it since the last build', async () => {
  const { typeCheck } = (await import(url)) as CompileModule;
  const cases: [string, (root: string) => void, Record<string, number | null>][] = [
    ['a deleted source', (root) => rmSync(join(root, 'src', 'other.ts')), { kept: 1, other: null }],
    ['a deleted output', (root) => rmSync(join(root, 'dist', 'other.js')), { kept: 1, other: 1 }],
    [
      'an output written by another build of different sources',
      (root) => {
        const output = join(root, 'dist', 'other.js');
        writeFileSync(output, source(2));
        const later = new Date(Date.now() + 60_000);
        utimesSync(output, later, later);
      },
      { kept: 1, other: 1 },
    ],
  ];
  for (const [name, change, expected] of cases) {
    const root = compiledProject();
    assert.equal(typeCheck(root, PROJECT, true), 0, name);
    change(root);
    assert.equal(typeCheck(root, PROJECT, true), 0, name);
    for (const [file, value] of Object.entries(expected)) {
      const output = join(root, 'dist', `${file}.js`);
      const actual = existsSync(output) ? readFileSync(output, 'utf8') : null;
      assert.equal(actual, value === null ? null : source(value), `${name}: ${file}.js`);
    }
    assert.ok(existsSync(join(root, 'dist', 'web', 'assets', 'app.js')), `${name}: another build's folder is left alone`);
  }
});

test('BULLPEN-689: an incremental build rewrites only what changed and keeps failing while a type error stands', async () => {
  const { typeCheck } = (await import(url)) as CompileModule;
  const root = compiledProject();
  assert.equal(typeCheck(root, PROJECT, true), 0);
  const untouched = statSync(join(root, 'dist', 'kept.js')).mtimeMs;
  writeFileSync(join(root, 'src', 'other.ts'), "export const value: number = 'no';\n");
  assert.notEqual(typeCheck(root, PROJECT, true), 0);
  assert.notEqual(typeCheck(root, PROJECT, true), 0, 'the second run must still report the error');
  assert.equal(statSync(join(root, 'dist', 'kept.js')).mtimeMs, untouched);
});

test('BULLPEN-831: every type check runs with the heap a 3 GB agent container gives Node, and one that outgrows it fails', async () => {
  const { typeCheck } = (await import(url)) as CompileModule;
  for (const incremental of [false, true]) {
    const heapFlags: Array<string | undefined> = [];
    const status = typeCheck(compiledProject(), PROJECT, incremental, (_command, args) => {
      heapFlags.push(args[0]);
      return { status: null };
    });
    assert.deepEqual([heapFlags, status], [['--max-old-space-size=1536'], null], `incremental: ${incremental}`);
  }
});
