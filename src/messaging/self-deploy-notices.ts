import type { SelfDeployDiffStat } from '../coordinator/self-deploy-record.js';
import type { Notice } from './notifier.js';

/**
 * BULLPEN-56: a Bullpen self-deploy that parks for Kevin's keg-stamper tap tells him at once, in one notice
 * pointing at @KegStampBot, and one short line when it resolves. Both are keyed by the self-deploy id, so
 * each goes out at most once per self-deploy (awaiting-deploy.ts checks the `notices` table for the ref).
 */

export const KEG_STAMP_BOT = '@KegStampBot';
export const KEG_STAMP_BOT_URL = 'https://t.me/KegStampBot';
const MAX_TITLE_CHARS = 120;
const MAX_REASON_CHARS = 200;

/** The park notice's ref: `selfdeploy:<id>`. */
export function parkNoticeRef(selfDeployId: string): string {
  return `selfdeploy:${selfDeployId}`;
}

/** The resolution line's ref: `selfdeploy:<id>:resolved`. */
export function resolutionNoticeRef(selfDeployId: string): string {
  return `${parkNoticeRef(selfDeployId)}:resolved`;
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** "3 files, +120 -14 lines", or a plain "unknown" when the run recorded no stat. */
export function diffSizeText(diff: SelfDeployDiffStat | undefined): string {
  if (diff === undefined) return 'unknown';
  return `${plural(diff.files, 'file')}, +${diff.insertions} -${diff.deletions} lines`;
}

export interface ParkNoticeInput {
  ticket: string;
  /** The ticket title from Workbench; undefined when it could not be read. */
  title: string | undefined;
  selfDeployId: string;
  diff: SelfDeployDiffStat | undefined;
}

export function parkNotice(input: ParkNoticeInput): Notice {
  const title = input.title === undefined || input.title.trim() === '' ? '' : ` "${clip(input.title, MAX_TITLE_CHARS)}"`;
  const text = [
    `Bullpen's self-deploy of ${input.ticket}${title} waits for your approval.`,
    `Diff: ${diffSizeText(input.diff)}.`,
    `Approve or reject in ${KEG_STAMP_BOT}: ${KEG_STAMP_BOT_URL}`,
  ].join('\n');
  return { kind: 'approval_request', text, ref: parkNoticeRef(input.selfDeployId) };
}

/** How a parked self-deploy ended, as the awaiting-deploy lifecycle decided it. */
export type SelfDeployResolution =
  | { kind: 'done'; releaseId: string | undefined }
  | { kind: 'blocked'; reason: string }
  | { kind: 'lost_claim' };

export function resolutionNotice(ticket: string, selfDeployId: string, resolution: SelfDeployResolution): Notice {
  let text: string;
  if (resolution.kind === 'done') {
    const release = resolution.releaseId === undefined ? '' : ` (release ${resolution.releaseId})`;
    text = `Bullpen's self-deploy of ${ticket} succeeded and is live${release}.`;
  } else if (resolution.kind === 'blocked') {
    text = `Bullpen's self-deploy of ${ticket} did not go live: ${clip(resolution.reason, MAX_REASON_CHARS)}`;
  } else {
    text = `Bullpen's self-deploy of ${ticket} ended: Bullpen lost the ticket's claim.`;
  }
  return { kind: 'job_report', text, ref: resolutionNoticeRef(selfDeployId) };
}
