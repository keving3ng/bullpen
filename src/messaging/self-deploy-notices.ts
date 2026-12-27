import type { SelfDeployDiffStat } from '../coordinator/self-deploy-record.js';
import { plainTitle, summaryPhrase } from '../store/ticket-summaries.js';
import type { TicketSummary } from '../store/ticket-summaries.js';
import type { Notice } from './notifier.js';
import { plainBlocker } from './plain-words.js';
import { NO_VERIFIED_REVIEW, releaseApproval } from './kevin-format.js';

export const KEG_STAMP_BOT = '@KegStampBot';
export const KEG_STAMP_BOT_URL = 'https://t.me/KegStampBot';
const UNKNOWN_CHANGE = 'a Bullpen change (its description could not be read)';

export function parkNoticeRef(selfDeployId: string): string {
  return `selfdeploy:${selfDeployId}`;
}

export function resolutionNoticeRef(selfDeployId: string): string {
  return `${parkNoticeRef(selfDeployId)}:resolved`;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

export interface TicketAbout {
  ticket: string;
  summary: TicketSummary | undefined;
  title: string | undefined;
  codePrefixes: readonly string[];
}

function titleOf(about: TicketAbout): string {
  return plainTitle(about.title, about.ticket, about.codePrefixes);
}

function phraseOf(about: TicketAbout): string {
  if (about.summary !== undefined) return summaryPhrase(about.summary);
  const title = titleOf(about);
  return title === '' ? UNKNOWN_CHANGE : `“${title}”`;
}

export interface ParkNoticeInput extends TicketAbout {
  selfDeployId: string;
  diff: SelfDeployDiffStat | undefined;
}

export function parkNotice(input: ParkNoticeInput): Notice {
  const title = titleOf(input);
  const text = releaseApproval({
    change: title === '' ? 'a change whose title could not be read' : title,
    changeIsTitle: title !== '',
    fullList: KEG_STAMP_BOT_URL,
        approveIn: KEG_STAMP_BOT,
  });
  return { kind: 'approval_request', text, ref: parkNoticeRef(input.selfDeployId), tickets: [{ id: input.ticket, title: titleOf(input) }] };
}

export type SelfDeployResolution =
  | { kind: 'done' }
  | { kind: 'blocked'; reason: string }
  | { kind: 'lost_claim' };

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

export function resolvedParkText(sent: string, about: TicketAbout, resolution: SelfDeployResolution): string {
  const status = `Bullpen update: ${resolvedLabel(resolution)}.`;
  const lead = sent.split('\n').findIndex((line) => line.startsWith('Bullpen update ready'));
  const lines = sent.split('\n').map((line, index) => (index === lead ? status : line));
  const withStatus = lead === -1 ? [status, ...lines] : lines;
  const kept = withStatus.filter((line) => !line.startsWith('I recommend ') && !line.startsWith(NO_VERIFIED_REVIEW) && !line.startsWith(`Check the change in ${KEG_STAMP_BOT}`));
  return [...kept, resolutionText(about, resolution)].join('\n');
}

function resolutionText(about: TicketAbout, resolution: SelfDeployResolution): string {
  const phrase = phraseOf(about);
  if (resolution.kind === 'done') return `Live now: ${phrase}. Nothing for you to do.`;
  if (resolution.kind === 'blocked') return blockedText(phrase, resolution.reason);
  return `Lost track of a deploy: ${phrase}. Bullpen lost its hold on the ticket, so it cannot tell whether it went live. Ask Leon to check.`;
}

export function offersRetry(resolution: SelfDeployResolution): boolean {
  if (resolution.kind === 'done') return false;
  if (resolution.kind === 'lost_claim') return true;
  return !/^self-deploy (rolled_back|rejected|superseded)\b/.test(resolution.reason);
}

export function resolutionNotice(about: TicketAbout, selfDeployId: string, resolution: SelfDeployResolution): Notice {
  return { kind: 'job_report', message: offersRetry(resolution) ? 'self_deploy.retry_offer' : 'self_deploy.resolved', text: resolutionText(about, resolution), ref: resolutionNoticeRef(selfDeployId), tickets: [{ id: about.ticket, title: titleOf(about) }] };
}
