import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { realFsOps } from '../fs-ops.js';
import { releasePaths, runReleaseSelfDeploy } from './workspace.js';

const RELEASE_ID = '05306986b4cbdcdc';
const OWNER_MASK = 0o077;
const OTHERS_TRAVERSE_ONLY = 0o711;

test('BULLPEN-165: the releases dir is traversable by coord even under Bullpen\'s 077 umask', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-release-'));
  const bundlePath = join(dataDir, 'seed.bundle');
  writeFileSync(bundlePath, 'not a real bundle');
  const previousMask = process.umask(OWNER_MASK);
  try {
    const outcome = await runReleaseSelfDeploy(realFsOps, {
      dataDir,
      user: undefined,
      releaseId: RELEASE_ID,
      bundlePath,
      kegToken: 'token',
      reviewerCredential: { key: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'credential' },
      selfDeployEnv: {},
      signal: AbortSignal.abort(),
    });
    assert.equal(outcome.step, 'clone');
    const releasesDir = join(dataDir, 'release');
    assert.equal(statSync(releasesDir).mode & 0o777, OTHERS_TRAVERSE_ONLY, 'a 0700 releases dir hides the bundle from coord (clone exit 128)');
    assert.equal(statSync(releasePaths(dataDir, RELEASE_ID).bundle).isFile(), true);
  } finally {
    process.umask(previousMask);
  }
});

test('BULLPEN-208: a long review keeps its first finding, so every minor finding can be filed', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-release-'));
  const source = join(dataDir, 'source');
  const bundlePath = join(dataDir, 'seed.bundle');
  mkdirSync(source);
  const identity = { name: 'release-fixture', version: '1.0.0' };
  writeFileSync(join(source, 'package.json'), JSON.stringify({ ...identity, scripts: { 'self-deploy': 'node print.js' } }));
  writeFileSync(join(source, 'package-lock.json'), JSON.stringify({ ...identity, lockfileVersion: 3, packages: { '': identity } }));
  writeFileSync(join(source, 'print.js'), "for (let n = 1; n <= 40; n += 1) console.log(`reviewer minor: note ${n} ${'x'.repeat(500)}`);");
  const git = (...args: string[]): void => { execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: source, stdio: 'ignore' }); };
  git('init', '-b', 'main');
  git('add', '.');
  git('commit', '-m', 'fixture');
  git('bundle', 'create', bundlePath, 'main');
  const outcome = await runReleaseSelfDeploy(realFsOps, {
    dataDir,
    user: undefined,
    releaseId: RELEASE_ID,
    bundlePath,
    kegToken: 'token',
    reviewerCredential: { key: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'credential' },
    selfDeployEnv: {},
    signal: new AbortController().signal,
  });
  assert.deepEqual([outcome.step, outcome.code], ['self-deploy', 0], outcome.output);
  assert.equal(outcome.output.match(/^reviewer minor: note \d+ /gm)?.length, 40);
});
