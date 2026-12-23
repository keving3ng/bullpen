import type { SelfDeployDiffStat } from '../coordinator/self-deploy-record.js';
import { plainTitle, summaryPhrase } from '../store/ticket-summaries.js';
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
 * The approval request quotes the run's own words and labels them; the resolution note uses them plainly:
 * "Live now: Small tickets now wait for a quiet hour to run, to stretch the weekly usage budget. Nothing for you to do."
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
  ticket: string;
  /** This run's plain what-and-why (src/store/ticket-summaries.ts); undefined when the run recorded none. */
  summary: TicketSummary | undefined;
  /** The Workbench title; undefined when it could not be read (or, for a resolution note with a summary, was not read). */
  title: string | undefined;
  /** Ticket prefixes of Bullpen's projects: their codes are taken out of the title. */
  codePrefixes: readonly string[];
}

function titleOf(about: TicketAbout): string {
  return plainTitle(about.title, about.ticket, about.codePrefixes);
}

/** The work in a few words, for the resolution note: the summary, else the quoted title. */
function phraseOf(about: TicketAbout): string {
  if (about.summary !== undefined) return summaryPhrase(about.summary);
  const title = titleOf(about);
  return title === '' ? UNKNOWN_CHANGE : `“${title}”`;
}

/**
 * The run asks for its own approval, so its words are quoted on their own line and labelled as unchecked, never
 * mixed into Bullpen's sentence; the Workbench title, which the run cannot edit, is shown too.
 */
function describedLines(about: TicketAbout): string[] {
  const title = titleOf(about);
  const lines = [title === '' ? 'Ticket title: could not be read.' : `Ticket title (from Workbench, as written there): “${title}”`];
  if (about.summary !== undefined) lines.push(`What the run says it does (its own words, not checked): “${summaryPhrase(about.summary)}”`);
  return lines;
}

function sizeLine(diff: SelfDeployDiffStat | undefined): string {
  if (diff === undefined) return 'Size: not recorded.';
  return `Size the run reported (not verified): ${plural(diff.files, 'file')}, +${diff.insertions} -${diff.deletions} lines.`;
}

export interface ParkNoticeInput extends TicketAbout {
  selfDeployId: string;
  diff: SelfDeployDiffStat | undefined;
}

/**
 * Example (illustrative):
 * Bullpen update ready, needs your OK.
 * Ticket title (from Workbench, as written there): “Run small tickets in quiet hours”
 * What the run says it does (its own words, not checked): “Small tickets now wait for a quiet hour to run, to stretch the weekly usage budget”
 * Size the run reported (not verified): 3 files, +120 -14 lines.
 * Check the change in @KegStampBot and approve or reject it there: https://t.me/KegStampBot
 */
export function parkNotice(input: ParkNoticeInput): Notice {
  const text = [
    'Bullpen update ready, needs your OK.',
    ...describedLines(input),
    sizeLine(input.diff),
    `Check the change in ${KEG_STAMP_BOT} and approve or reject it there: ${KEG_STAMP_BOT_URL}`,
  ].join('\n');
  return { kind: 'approval_request', text, ref: parkNoticeRef(input.selfDeployId), tickets: [{ id: input.ticket, title: titleOf(input) }] };
}

/** How a parked self-deploy ended, as the awaiting-deploy lifecycle decided it. */
export type SelfDeployResolution =
  | { kind: 'done' }
  | { kind: 'blocked'; reason: string }
  | { kind: 'lost_claim' };

/** What Kevin is told for a blocked resolution, from Keg's state in the reason (self-deploy-record.ts writes it). */
function blockedText(phrase: string, reason: string): string {
  if (/^self-deploy rolled_back\b/.test(reason)) {
    const why = /health|watch/i.test(reason) ? 'It failed its health check after going live, so' : 'Something went wrong after it went out (details in Workbench), so';
    return `Rolled back: ${phrase}. ${why} Keg put the previous version back. Nothing for you to do.`;
  }
  if (/^self-deploy rejected\b/.test(reason)) return `Not shipped: ${phrase}. It was rejected in keg-stamper, so nothing changed.`;
  if (/^self-deploy superseded\b/.test(reason)) return `Not shipped: ${phrase}. A newer Bullpen deploy replaced it. Nothing for you to do.`;
  if (/^self-deploy approval not given/.test(reason)) {
    return `Not shipped: ${phrase}. Nobody approved it within 7 days, so Bullpen stopped waiting. Ask Leon to retry if you still want it.`;
  }
  const what = plainBlocker(reason).phrase.replace(/\s*\(details in Workbench\)$/, '');
  return `Didn't go live: ${phrase}. What went wrong: ${what}. Details are in Workbench; ask Leon to retry if you still want it.`;
}

/** BULLPEN-100: the park notice's status label once the self-deploy resolved. Labels only. */
function resolvedLabel(resolution: SelfDeployResolution): string {
  if (resolution.kind === 'done') return 'live';
  if (resolution.kind === 'lost_claim') return 'outcome unknown';
  const reason = resolution.reason;
  if (/^self-deploy rolled_back\b/.test(reason)) return 'rolled back';
  if (/^self-deploy rejected\b/.test(reason)) return 'rejected';
  if (/^self-deploy superseded\b/.test(reason)) return 'replaced by a newer deploy';
  if (/^self-deploy approval not given/.test(reason)) return 'not approved within 7 days';
  return 'did not go live';
}

/**
 * BULLPEN-100: the park notice as sent, edited once the self-deploy resolved: its "needs your OK" lead becomes one status
 * line and the keg-stamper step becomes the resolution line (LEON-NOTICE); the title, words and size lines stay as Kevin saw them.
 */
export function resolvedParkText(sent: string, about: TicketAbout, resolution: SelfDeployResolution): string {
  const status = `Bullpen update: ${resolvedLabel(resolution)}.`;
  // BULLPEN-101: a ticket header may sit above the lead line; the status line takes the lead's place, under the header.
  const lead = sent.split('\n').findIndex((line) => line.startsWith('Bullpen update ready'));
  const lines = sent.split('\n').map((line, index) => (index === lead ? status : line));
  const withStatus = lead === -1 ? [status, ...lines] : lines;
  const kept = withStatus.filter((line) => !line.startsWith(`Check the change in ${KEG_STAMP_BOT}`));
  return [...kept, resolutionText(about, resolution)].join('\n');
}

function resolutionText(about: TicketAbout, resolution: SelfDeployResolution): string {
  const phrase = phraseOf(about);
  if (resolution.kind === 'done') return `Live now: ${phrase}. Nothing for you to do.`;
  if (resolution.kind === 'blocked') return blockedText(phrase, resolution.reason);
  return `Lost track of a deploy: ${phrase}. Bullpen lost its hold on the ticket, so it cannot tell whether it went live. Ask Leon to check.`;
}

function offersRetry(resolution: SelfDeployResolution): boolean {
  if (resolution.kind === 'done') return false;
  if (resolution.kind === 'lost_claim') return true;
  return !/^self-deploy (rolled_back|rejected|superseded)\b/.test(resolution.reason);
}

export function resolutionNotice(about: TicketAbout, selfDeployId: string, resolution: SelfDeployResolution): Notice {
  return { kind: 'job_report', message: offersRetry(resolution) ? 'self_deploy.retry_offer' : 'self_deploy.resolved', text: resolutionText(about, resolution), ref: resolutionNoticeRef(selfDeployId), tickets: [{ id: about.ticket, title: titleOf(about) }] };
}
