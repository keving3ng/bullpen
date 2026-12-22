import { test } from 'node:test';
import assert from 'node:assert/strict';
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

test('BULLPEN-307: committed and untracked changes are listed; a git failure rejects so the caller can fail safe', async () => {
  const runs: string[][] = [];
  const git = (args: string[]) => {
    runs.push(args);
    if (args[0] === 'diff') return Promise.resolve({ code: 0, stdout: 'web/app.css\nsrc/a.ts\n', stderr: '' });
    return Promise.resolve({ code: 0, stdout: 'web/new.svg\n', stderr: '' });
  };
  assert.deepEqual(await changedFiles(git, '/wt', 'origin/main'), ['web/app.css', 'src/a.ts', 'web/new.svg']);
  const failing = () => Promise.resolve({ code: 128, stdout: '', stderr: 'not a repository' });
  await assert.rejects(changedFiles(failing, '/wt', 'origin/main'), /not a repository/);
});
