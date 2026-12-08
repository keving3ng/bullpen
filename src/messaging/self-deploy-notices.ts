import type { SelfDeployDiffStat } from '../coordinator/self-deploy-record.js';
import { ticketPhrase } from '../store/ticket-summaries.js';
import type { TicketSummary } from '../store/ticket-summaries.js';
import type { Notice } from './notifier.js';
import { plainBlocker } from './plain-words.js';

/**
 * BULLPEN-56: a Bullpen self-deploy that parks for Kevin's keg-stamper tap tells him at once, in one notice
 * pointing at @KegStampBot, and one short line when it resolves. Both are keyed by the self-deploy id, so
 * each goes out at most once per self-deploy (awaiting-deploy.ts checks the `notices` table for the ref).
 *
 * BULLPEN-80: each reads like a short note from a colleague, for someone who has forgotten the ticket: what the
 * change is and why (the ticket's stored summary, else its title), then what Kevin needs to do. No ticket code,
 * self-deploy or release id, or commit hash: Kevin acts in keg-stamper, never by id.
 *
 * Example, the BULLPEN-71 deploy: "Live now: Simple tickets now run on Sonnet instead of Opus, to stretch the
 * weekly usage budget. Nothing for you to do."
 */

export const KEG_STAMP_BOT = '@KegStampBot';
export const KEG_STAMP_BOT_URL = 'https://t.me/KegStampBot';
/** Said when neither a summary nor a title could be read. */
const UNKNOWN_CHANGE = 'a Bullpen change (its description could not be read)';

/** The park notice's ref: `selfdeploy:<id>`. */
export function parkNoticeRef(selfDeployId: string): string {
  return `selfdeploy:${selfDeployId}`;
}

/** The resolution line's ref: `selfdeploy:<id>:resolved`. */
export function resolutionNoticeRef(selfDeployId: string): string {
  return `${parkNoticeRef(selfDeployId)}:resolved`;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** What the notices know about the ticket. Both come from outside Bullpen's code: the run, or Workbench. */
export interface TicketAbout {
  /** The run's plain what-and-why (src/store/ticket-summaries.ts); undefined when the run recorded none. */
  summary: TicketSummary | undefined;
  /** The Workbench title, read only when there is no summary; undefined when it could not be read. */
  title: string | undefined;
}

function phraseOf(about: TicketAbout): string {
  return ticketPhrase(about.summary, about.title, UNKNOWN_CHANGE);
}

/**
 * The last, secondary line: whose words the description is (the run asks for its own approval, so its words are
 * never presented as checked) and the diff size it reported; keg-stamper shows Keg's own view.
 */
function sourceLine(about: TicketAbout, diff: SelfDeployDiffStat | undefined): string {
  const source = about.summary !== undefined ? 'As the run describes it' : about.title !== undefined ? 'As the ticket title puts it' : 'Bullpen could not say more';
  const size = diff === undefined ? '' : ` (${plural(diff.files, 'file')}, +${diff.insertions} -${diff.deletions} lines)`;
  return `${source}${size}; keg-stamper shows what Keg checked.`;
}

export interface ParkNoticeInput extends TicketAbout {
  selfDeployId: string;
  diff: SelfDeployDiffStat | undefined;
}

/**
 * "Bullpen update ready, needs your OK: Simple tickets now run on Sonnet instead of Opus, to stretch the weekly
 * usage budget." Then the one step (Approve or Reject in @KegStampBot), then whose description it is.
 */
export function parkNotice(input: ParkNoticeInput): Notice {
  const text = [
    `Bullpen update ready, needs your OK: ${phraseOf(input)}.`,
    `Approve or reject it in ${KEG_STAMP_BOT}: ${KEG_STAMP_BOT_URL}`,
    sourceLine(input, input.diff),
  ].join('\n');
  return { kind: 'approval_request', text, ref: parkNoticeRef(input.selfDeployId) };
}

/** How a parked self-deploy ended, as the awaiting-deploy lifecycle decided it. */
export type SelfDeployResolution =
  | { kind: 'done' }
  | { kind: 'blocked'; reason: string }
  | { kind: 'lost_claim' };

/** What Kevin is told for a blocked resolution, from Keg's state in the reason (self-deploy-record.ts writes it). */
function blockedText(phrase: string, reason: string): string {
  if (/^self-deploy rolled_back\b/.test(reason)) {
    return `Rolled back: ${phrase}. It failed its health check after going live, so Keg put the previous version back. Nothing for you to do.`;
  }
  if (/^self-deploy rejected\b/.test(reason)) return `Not shipped: ${phrase}. It was rejected in keg-stamper, so nothing changed.`;
  if (/^self-deploy superseded\b/.test(reason)) return `Not shipped: ${phrase}. A newer Bullpen deploy replaced it. Nothing for you to do.`;
  if (/^self-deploy approval not given/.test(reason)) {
    return `Not shipped: ${phrase}. Nobody approved it within 7 days, so Bullpen stopped waiting. Ask Leon to retry if you still want it.`;
  }
  const what = plainBlocker(reason).phrase.replace(/\s*\(details in Workbench\)$/, '');
  return `Didn't go live: ${phrase}. What went wrong: ${what}. Details are in Workbench; ask Leon to retry if you still want it.`;
}

export function resolutionNotice(about: TicketAbout, selfDeployId: string, resolution: SelfDeployResolution): Notice {
  const phrase = phraseOf(about);
  let text: string;
  if (resolution.kind === 'done') {
    text = `Live now: ${phrase}. Nothing for you to do.`;
  } else if (resolution.kind === 'blocked') {
    text = blockedText(phrase, resolution.reason);
  } else {
    text = `Lost track of a deploy: ${phrase}. Bullpen lost its hold on the ticket, so it cannot tell whether it went live. Ask Leon to check.`;
  }
  return { kind: 'job_report', text, ref: resolutionNoticeRef(selfDeployId) };
}
