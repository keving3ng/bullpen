import type { OverflowCapInfo } from '../coordinator/supervisor.js';
import { plainTitle } from '../store/ticket-summaries.js';
import type { Notice } from './notifier.js';

/**
 * The notice Kevin gets the first time a ticket is dispatched under a standing directive (never #0). BULLPEN-80: the
 * work is named by its quoted title (no run has described it yet), never by ticket code; the rule's number stays
 * (/revoke uses it).
 */
export function ruleFiredNotice(directiveId: number, project: string, ticket: string, title: string, codePrefixes: readonly string[]): string {
  const name = plainTitle(title, ticket, codePrefixes);
  const work = name === '' ? 'a ticket with no title' : `“${name}”`;
  return `Standing rule #${directiveId} started work on ${project}: ${work}. Nothing for you to do.`;
}

/**
 * Sent once per local month, when the monthly overflow cap first refuses an urgent dispatch. BULLPEN-80: what
 * happened, what it means, then what Kevin can do; it names no ticket.
 */
export function overflowCapNotice(spentUsd: number, capUsd: number): string {
  return `This month's backup API budget is used up ($${spentUsd} of $${capUsd}), so urgent work now waits for the subscription limit to reset instead of using the API key. Nothing to do unless you want more: the cap is set in code.`;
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
