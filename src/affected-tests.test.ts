import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

interface Change {
  status: string;
  path: string;
}
interface Selection {
  fullReason?: string;
  tests?: ReadonlyArray<{ path: string }>;
}
interface AffectedModule {
  selectTests(root: string, changes: readonly Change[]): Selection;
}

const url = pathToFileURL(resolve(import.meta.dirname, '../scripts/affected-tests.mjs')).href;
const loadSelector = async (): Promise<AffectedModule> => (await import(url)) as AffectedModule;

const TREE: Readonly<Record<string, string>> = {
  'src/leaf.ts': 'export const leaf = 1;\n',
  'src/middle.ts': "export { leaf } from './leaf.js';\n",
  'src/static.test.ts': "import { leaf } from './middle.js';\n",
  'src/dynamic.test.ts': "await import('./middle.js');\n",
  'src/types-only.test.ts': "import type { leaf } from './leaf.js';\n",
  'src/child.ts': 'export {};\n',
  'src/spawner.ts': "export const child = new URL('./child.js', import.meta.url);\n",
  'src/spawner.test.ts': "import { child } from './spawner.js';\n",
  'src/tasks/one.ts': 'export {};\n',
  'src/loader.ts': "export const tasks = new URL('./tasks/', import.meta.url);\nexport const load = (file: string) => import(file);\n",
  'src/loader.test.ts': "import { load } from './loader.js';\n",
  'src/scan.test.ts': "const root = new URL('..', import.meta.url);\n",
  'src/site/dir.ts': "export const dir = new URL('.', import.meta.url);\n",
  'src/server.ts': "export { dir } from './site/dir.js';\n",
  'src/server.test.ts': "import { dir } from './server.js';\n",
  'web/panel.ts': 'export {};\n',
  'web/panel.test.ts': "import './panel.js';\n",
};
const ALWAYS = ['src/loader.test.ts', 'src/scan.test.ts', 'src/server.test.ts'];

function tree(): string {
  const root = mkdtempSync(join(tmpdir(), 'affected-tests-'));
  for (const [path, text] of Object.entries(TREE)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test('BULLPEN-683: a change selects the tests that reach it, plus those that reach an untraceable read, even through an import', async (t) => {
  const root = tree();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { selectTests } = await loadSelector();
  const cases: ReadonlyArray<readonly [string, string[]]> = [
    ['src/leaf.ts', ['src/dynamic.test.ts', 'src/static.test.ts', ...ALWAYS]],
    ['src/child.ts', ['src/spawner.test.ts', ...ALWAYS]],
    ['src/tasks/one.ts', ALWAYS],
    ['src/types-only.test.ts', ['src/types-only.test.ts', ...ALWAYS]],
    ['web/panel.ts', ['web/panel.test.ts', ...ALWAYS]],
    ['README.md', []],
    ['docs/OPERATIONS.md', []],
  ];
  for (const [path, expected] of cases) {
    const selected = selectTests(root, [{ status: 'M', path }]).tests?.map((each) => each.path);
    assert.deepEqual(selected, [...expected].sort(), path);
  }
});

test('BULLPEN-683: a change that cannot be mapped to tests runs the full suite', async (t) => {
  const root = tree();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { selectTests } = await loadSelector();
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['M', 'package.json'],
    ['M', 'package-lock.json'],
    ['M', 'tsconfig.json'],
    ['M', 'Dockerfile'],
    ['M', '.github/workflows/test.yml'],
    ['M', 'scripts/run-tests.mjs'],
    ['M', 'web/styles.css'],
    ['M', 'test/fixtures/README.md'],
    ['M', 'src/loader.ts'],
    ['D', 'src/gone.ts'],
    ['T', 'src/leaf.ts'],
  ];
  for (const [status, path] of cases) {
    const selection = selectTests(root, [{ status: 'M', path: 'src/leaf.ts' }, { status, path }]);
    assert.ok(selection.fullReason?.startsWith(path), `${status} ${path}`);
  }
});
