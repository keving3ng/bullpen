import type { DatabaseSync } from 'node:sqlite';
import { latestReleaseOfHead } from '../release/store.js';
import type { ReleaseJobClaim } from './observer.js';

export function releaseJobClaimOf(db: DatabaseSync, commit: string): ReleaseJobClaim {
  const state = latestReleaseOfHead(db, commit)?.state;
  if (state === 'preparing' || state === 'submitted') return 'working';
  return state === 'succeeded' ? 'recorded' : 'none';
}
