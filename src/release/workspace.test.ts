import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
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
      announceLoosening: async () => {},
      releaseCommit: 'a'.repeat(40),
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


test('BULLPEN-675: a test user that cannot be swept aborts the release before anything is prepared', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-release-'));
  const bundlePath = join(dataDir, 'seed.bundle');
  writeFileSync(bundlePath, 'not a real bundle');
  const outcome = await runReleaseSelfDeploy(realFsOps, {
    dataDir,
    user: undefined,
    testUser: { uid: 1009, gid: 1009 },
    sweep: async () => { throw new Error('the release test user still has processes running: 42'); },
    releaseId: RELEASE_ID,
    bundlePath,
    kegToken: 'token',
    reviewerCredential: { key: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'credential' },
    selfDeployEnv: {},
    announceLoosening: async () => {},
    releaseCommit: 'a'.repeat(40),
    signal: new AbortController().signal,
  });
  assert.deepEqual([outcome.step, outcome.code, outcome.output], ['sweep', 1, 'the release test user still has processes running: 42']);
  assert.equal(existsSync(releasePaths(dataDir, RELEASE_ID).dir), false);
});
