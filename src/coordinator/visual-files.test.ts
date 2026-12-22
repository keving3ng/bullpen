import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changedFiles, isVisualPath } from './visual-files.js';

test('BULLPEN-307: component, style, markup, template and image files are visual; code and docs are not', () => {
  const cases: [string, boolean][] = [
    ['web/src/Card.tsx', true],
    ['web/src/Card.jsx', true],
    ['web/app.css', true],
    ['web/theme.SCSS', true],
    ['web/index.html', true],
    ['web/logo.svg', true],
    ['web/hero.PNG', true],
    ['templates/mail.hbs', true],
    ['src/lexer.ts', false],
    ['src/render.ts', false],
    ['scripts/build.mjs', false],
    ['docs/notes.md', false],
    ['package.json', false],
  ];
  for (const [path, expected] of cases) {
    assert.equal(isVisualPath(path), expected, path);
  }
});

test('BULLPEN-307: a directory git cannot read makes changedFiles reject, so the caller can say so', async () => {
  const notARepo = mkdtempSync(join(tmpdir(), 'bullpen-307-'));
  await assert.rejects(changedFiles(notARepo, 'origin/main'));
});
