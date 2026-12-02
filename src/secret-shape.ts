import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';

export const OAUTH_TOKEN_PREFIX = 'sk-ant-oat';
export const GITHUB_FINE_GRAINED_PREFIX = 'github_pat_';
export const GITHUB_CLASSIC_PREFIX = 'ghp_';

const SHAPE_ACTOR = 'bullpen';
const SHAPE_STAGE = 'secret_shape';

/**
 * Appends an `error` event (stage `secret_shape`) when `value` starts with none of `prefixes`.
 * The payload names the secret and the expected prefixes; it never carries any part of the value.
 * Returns whether the shape was acceptable.
 */
export function checkSecretShape(
  db: DatabaseSync,
  redactor: Redactor,
  secretName: string,
  value: string,
  prefixes: readonly string[],
): boolean {
  if (prefixes.some((prefix) => value.startsWith(prefix))) return true;
  appendEvent(db, redactor, {
    actor: SHAPE_ACTOR,
    kind: 'error',
    payload: {
      stage: SHAPE_STAGE,
      secret: secretName,
      message: `secret ${secretName} does not look right: expected it to start with ${prefixes.join(' or ')}`,
    },
  });
  return false;
}
