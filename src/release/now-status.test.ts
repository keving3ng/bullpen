import { test } from 'node:test';
import assert from 'node:assert/strict';
import { releaseNowStatus } from './now-status.js';
import type { ReleaseNowView } from './now-status.js';

const WAITING: ReleaseNowView = { latest: undefined, releasing: false, earlierOpen: false, nothingToShip: undefined, waitingForRuns: [], waitWords: undefined, noCredential: false, usageBackAt: undefined, tz: 'America/Toronto', waitExpired: false, watchExpired: false };

test('BULLPEN-376 (review): a request behind an earlier release Keg still holds ends after a day', () => {
  assert.deepEqual(releaseNowStatus({ ...WAITING, earlierOpen: true }).done, false, 'it waits for the earlier release');
  assert.deepEqual(releaseNowStatus({ ...WAITING, earlierOpen: true, waitExpired: true, watchExpired: true }).done, true, 'it stops watching after a day');
});
