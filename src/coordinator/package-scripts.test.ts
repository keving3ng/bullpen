import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { packageScriptsIn } from './package-scripts.js';
import { UncuttableSteps } from './uncuttable-step.js';

const ROOT_SCRIPTS = {
  'ship-it': 'tsc && wrangler deploy', chained: 'npm run ship-it', loop: 'npm run loop', serve: 'vite &', build: 'tsc',
  seed: 'psql -f seed.sql', guarded: 'tsc', postguarded: 'git push origin HEAD:main', clash: 'tsc', test: 'node --test',
};

function protectionOf(workDir: string, command: string): string {
  const steps = new UncuttableSteps();
  steps.started({ id: 'tu_1', command, background: false }, { deployCommand: undefined, pushesToMain: true, scripts: packageScriptsIn(workDir, () => undefined) });
  if (steps.current() === undefined) return 'none';
  steps.ended('tu_1');
  return steps.current() === undefined ? 'while_open' : 'lasting';
}

function withWorkDir(files: Record<string, string>, check: (workDir: string) => void): void {
  const workDir = mkdtempSync(join(tmpdir(), 'bullpen-scripts-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(workDir, name)), { recursive: true });
      writeFileSync(join(workDir, name), content);
    }
    check(workDir);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

test('BULLPEN-430: a package script is judged by the command it runs, wherever its package.json is', () => {
  const files = {
    'package.json': JSON.stringify({ scripts: ROOT_SCRIPTS }),
    'app/package.json': JSON.stringify({ scripts: { release: 'helm upgrade app .', clash: 'git push' } }),
    'node_modules/x/package.json': '{ not json',
  };
  withWorkDir(files, (workDir) => {
    const cases: Array<[string, string]> = [
      ['npm run ship-it', 'lasting'],
      ['OUT=$(npm run --silent ship-it 2>&1)', 'lasting'],
      ['yarn ship-it', 'lasting'],
      ['npm run chained', 'lasting'],
      ['npm run guarded', 'lasting'],
      ['npm run serve', 'lasting'],
      ['cd app && npm run release', 'lasting'],
      ['npm --prefix ./app run release', 'lasting'],
      ['npm run clash', 'lasting'],
      ['npm run seed', 'while_open'],
      ['npm run build', 'none'],
      ['npm run loop', 'none'],
      [`cd ${workDir} && npm run build`, 'none'],
      ['npm test', 'none'],
      ['npm ci', 'while_open'],
      ['npm run no-such-script', 'lasting'],
      ['npm run "$STEP"', 'lasting'],
      ['cd /elsewhere && npm run build', 'lasting'],
      ['cd .. && npm run build', 'lasting'],
      ['npm --prefix ~/other run build', 'lasting'],
    ];
    for (const [command, expected] of cases) assert.equal(protectionOf(workDir, command), expected, command);
  });
});

test('BULLPEN-430: a package.json that is missing, broken, a link or too large protects the run', () => {
  const good = JSON.stringify({ scripts: { build: 'tsc' } });
  const cases: Array<[string, Record<string, string>]> = [
    ['missing', { 'README.md': 'x' }],
    ['not JSON', { 'package.json': '{' }],
    ['scripts are not text', { 'package.json': '{"scripts":{"build":1}}' }],
    ['one of two is broken', { 'package.json': good, 'app/package.json': '{' }],
    ['too large', { 'package.json': `${good}${' '.repeat(2_000_000)}` }],
  ];
  for (const [name, files] of cases) withWorkDir(files, (workDir) => assert.equal(protectionOf(workDir, 'npm run build'), 'lasting', name));
  withWorkDir({ 'real.json': good }, (workDir) => {
    symlinkSync(join(workDir, 'real.json'), join(workDir, 'package.json'));
    assert.equal(protectionOf(workDir, 'npm run build'), 'lasting', 'a link');
  });
  assert.equal(protectionOf('/nonexistent/work-dir', 'npm run build'), 'lasting', 'no work dir');
});
