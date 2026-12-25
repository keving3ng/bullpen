import type { DatabaseSync } from 'node:sqlite';
import { appendEvent, readLatestEventsOfStage } from '../store/events.js';
import type { StoredEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { cutCredentialShapes } from '../web/client-json.js';

const ACTOR = 'release';
export const REVIEWER_BLOCKED_STAGE = 'release_reviewer_blocked';
const MAX_BLOCK_REASON_CHARS = 300;

export interface ReviewerBlock {
  release: string;
  blocked: readonly string[];
  reason: string;
  planHead: string;
}

function publicReason(redactor: Redactor, reason: string): string {
  const flat = cutCredentialShapes(redactor.redact(reason)).replace(/\s+/g, ' ').trim();
  if (flat.length <= MAX_BLOCK_REASON_CHARS) return flat;
  return `${flat.slice(0, MAX_BLOCK_REASON_CHARS - 1)}…`;
}

export interface ReviewerBlockView {
  id: number;
  ts: string;
  project: string | undefined;
  release: unknown;
  blocked: unknown;
  blockReason: unknown;
  planHead: unknown;
}

function toBlockView(event: StoredEvent): ReviewerBlockView {
  return {
    id: event.id,
    ts: event.ts,
    project: event.project,
    release: event.payload['release'],
    blocked: event.payload['blocked'],
    blockReason: event.payload['blockReason'],
    planHead: event.payload['planHead'],
  };
}

export function readReviewerBlocks(db: DatabaseSync, limit: number): ReviewerBlockView[] {
  return readLatestEventsOfStage(db, 'deploy', REVIEWER_BLOCKED_STAGE, limit).events.map(toBlockView);
}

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
