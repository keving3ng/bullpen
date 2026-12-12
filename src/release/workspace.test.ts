import assert from 'node:assert/strict';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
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
    // An aborted signal ends the clone at once; the workspace is prepared before it.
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
