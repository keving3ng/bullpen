import { isRecord } from '../errors.js';
import { COMMIT_SHA_PATTERN } from '../selfdeploy/submit.js';

export interface KegRelease {
  id: string;
  createdSeconds: number;
  commit: string | undefined;
}

export function newestKegRelease(payload: unknown): KegRelease | undefined {
  const items = isRecord(payload) ? payload['items'] : undefined;
  if (!Array.isArray(items)) throw new Error('the release list has no items');
  const newest: unknown = items[0];
  if (newest === undefined) return undefined;
  if (!isRecord(newest)) throw new Error('the newest release is not an object');
  const { id, created, commit } = newest;
  if (typeof id !== 'string' || id === '' || typeof created !== 'number') throw new Error('the newest release has no id or time');
  if (commit === null || commit === undefined) return { id, createdSeconds: created, commit: undefined };
  if (typeof commit !== 'string' || !COMMIT_SHA_PATTERN.test(commit)) throw new Error('the newest release has a malformed commit');
  return { id, createdSeconds: created, commit };
}
