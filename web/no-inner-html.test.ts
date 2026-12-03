import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

// dist/web-test/no-inner-html.test.js -> <repo>/web
const WEB_DIR = fileURLToPath(new URL('../../web/', import.meta.url));
const SOURCE_EXTENSIONS = ['.ts', '.html'];
const TEST_SUFFIX = '.test.ts';
/** Every DOM API that parses a string as markup. The names are split so this file does not match itself. */
const MARKUP_SINKS = [
  ['inner', 'HTML'],
  ['outer', 'HTML'],
  ['insertAdjacent', 'HTML'],
  ['document.', 'write'],
  ['DOM', 'Parser'],
  ['createContextual', 'Fragment'],
  ['src', 'doc'],
  ['set', 'HTMLUnsafe'],
  ['parse', 'HTMLUnsafe'],
].map((parts) => parts.join(''));

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    if (entry.isFile() && SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext)) && !entry.name.endsWith(TEST_SUFFIX)) files.push(path);
  }
  return files;
}

test('ui escapes untrusted text: no web source uses a markup-parsing DOM API', () => {
  const files = sourceFiles(WEB_DIR);
  assert.ok(files.some((file) => file.endsWith('escape.ts')), `web sources not found under ${WEB_DIR}`);
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const sink of MARKUP_SINKS) assert.equal(source.includes(sink), false, `${file} uses ${sink}`);
  }
});
