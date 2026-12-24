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

test('BULLPEN-430: looking up scripts is bounded: too many or too large package.json files, or too many scripts in one command, protect the run quickly', () => {
  const small = JSON.stringify({ scripts: { build: 'tsc' } });
  const large = JSON.stringify({ scripts: { build: 'tsc' }, padding: 'x'.repeat(200_000) });
  const copies = (count: number, content: string): Record<string, string> => Object.fromEntries(Array.from({ length: count }, (_, index) => [`p${index}/package.json`, content]));
  const names = Array.from({ length: 60 }, (_, index) => `s${index}`);
  const manyScripts = JSON.stringify({ scripts: Object.fromEntries(names.map((name) => [name, 'tsc'])) });
  const slowLine = 'docker git gh '.repeat(700);
  const slow = JSON.stringify({ scripts: Object.fromEntries(names.slice(0, 40).map((name) => [name, slowLine])) });
  const cases: Array<[string, Record<string, string>, string, string]> = [
    ['a few packages', copies(20, small), 'npm run build', 'none'],
    ['too many files', copies(1_000, small), 'npm run build', 'lasting'],
    ['too many bytes in all', copies(20, large), 'npm run build', 'lasting'],
    ['some scripts', { 'package.json': manyScripts }, names.slice(0, 20).map((name) => `npm run ${name}`).join('; '), 'none'],
    ['too many scripts', { 'package.json': manyScripts }, names.map((name) => `npm run ${name}`).join('; '), 'lasting'],
    ['scripts that are slow to read', { 'package.json': slow }, names.slice(0, 40).map((name) => `npm run ${name}`).join('; '), 'while_open'],
  ];
  for (const [name, files, command, expected] of cases) {
    withWorkDir(files, (workDir) => {
      const began = performance.now();
      assert.equal(protectionOf(workDir, command), expected, name);
      const tookMs = performance.now() - began;
      assert.ok(tookMs < 1_000, `${name}: took ${Math.round(tookMs)} ms`);
    });
  }
});

test('BULLPEN-430: one command reads the package.json files once, however many scripts it runs', () => {
  withWorkDir({ 'package.json': '{' }, (workDir) => {
    const problems: unknown[] = [];
    const rules = { deployCommand: undefined, pushesToMain: true, scripts: packageScriptsIn(workDir, (error) => problems.push(error)) };
    new UncuttableSteps().started({ id: 'tu_1', command: 'npm run build && npm run types', background: false }, rules);
    assert.equal(problems.length, 1);
  });
});
