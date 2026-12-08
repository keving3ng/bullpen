import type { OverflowCapInfo } from '../coordinator/supervisor.js';
import { plainTitle, summaryPhrase } from '../store/ticket-summaries.js';
import type { TicketSummary } from '../store/ticket-summaries.js';
import type { Notice } from './notifier.js';

/**
 * The notice Kevin gets the first time a ticket is dispatched under a standing directive (never #0). BULLPEN-80: the
 * work is named by its plain summary, else its title, never by ticket code; the rule's number stays (/revoke uses it).
 */
export function ruleFiredNotice(directiveId: number, project: string, ticket: string, summary: TicketSummary | undefined, title: string): string {
  const name = plainTitle(title, ticket);
  const work = summary !== undefined ? summaryPhrase(summary) : name === '' ? 'a ticket with no title' : `“${name}”`;
  return `Standing rule #${directiveId} started work on ${project}: ${work}. Nothing for you to do.`;
}

/** Sent once per local month, when the monthly overflow cap first refuses an urgent dispatch. */
export function overflowCapNotice(spentUsd: number, capUsd: number): string {
  return `The monthly overflow API budget is used up ($${spentUsd} of $${capUsd}). Urgent work cannot use the API key until next month. Raise the cap in code or wait for the subscription window to reset.`;
}

/**
 * The supervisor's `onOverflowCap` callback. The supervisor calls it once per local month (when it logs
 * the `overflow_cap` event), so the `question` notice goes out once per month. Failures reach `onError`.
 */
export function overflowCapHandler(notify: (notice: Notice) => Promise<unknown>, onError: (error: unknown) => void): (info: OverflowCapInfo) => void {
  return (info) => {
    const notice: Notice = { kind: 'question', text: overflowCapNotice(info.spentUsd, info.capUsd) };
    Promise.resolve().then(() => notify(notice)).catch(onError);
  };
}
