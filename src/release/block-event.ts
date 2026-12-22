import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { cutCredentialShapes } from '../web/client-json.js';

/** The release job's actor, as its other events name it. */
const ACTOR = 'release';
export const REVIEWER_BLOCKED_STAGE = 'release_reviewer_blocked';
/** A block reason is one short line, never a raw log. */
const MAX_BLOCK_REASON_CHARS = 300;

/** BULLPEN-331: a release the reviewer refused, as the open page may show it. */
export interface ReviewerBlock {
  /** The release row's id. */
  release: string;
  /** The tickets the reviewer blocked. */
  blocked: readonly string[];
  /** Why, in the reviewer's words; redacted and cut to one short line here. */
  reason: string;
  /** Main's head the release was planned from, so a stale head is visible. */
  planHead: string;
}

/** The reason as one short line with no known secret and no credential-shaped text. */
function publicReason(redactor: Redactor, reason: string): string {
  const flat = cutCredentialShapes(redactor.redact(reason)).replace(/\s+/g, ' ').trim();
  if (flat.length <= MAX_BLOCK_REASON_CHARS) return flat;
  return `${flat.slice(0, MAX_BLOCK_REASON_CHARS - 1)}…`;
}

/** BULLPEN-331: one `deploy` event naming the blocked tickets, a short redacted reason and the plan head. */
export function recordReviewerBlock(db: DatabaseSync, redactor: Redactor, project: string, block: ReviewerBlock): void {
  appendEvent(db, redactor, {
    actor: ACTOR,
    kind: 'deploy',
    project,
    payload: {
      stage: REVIEWER_BLOCKED_STAGE,
      release: block.release,
      blocked: [...block.blocked],
      blockReason: publicReason(redactor, block.reason),
      planHead: block.planHead,
    },
  });
}
