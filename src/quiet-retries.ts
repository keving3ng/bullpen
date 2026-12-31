import type { DatabaseSync } from 'node:sqlite';
import type { RetryStore } from './retry-limit.js';

export function quietRetries(db: DatabaseSync, now: () => Date = () => new Date()): RetryStore {
  return { db, now, tellLost: async () => undefined, reportError: () => undefined };
}
