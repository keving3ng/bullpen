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
 * Sent once per provider per local month, when its monthly cap first refuses a start. BULLPEN-80: what happened,
 * what it means, then what Kevin can do; it names no ticket.
 */
export function overflowCapNotice(info: OverflowCapInfo): string {
  if (info.provider === 'openrouter') {
    return `This month's OpenRouter budget is used up ($${info.spentUsd} of $${info.capUsd}), so tickets you name now wait for the subscription limit to reset. Nothing to do unless you want more: raise BULLPEN_OPENROUTER_MONTHLY_USD.`;
  }
  return `This month's API credit budget is used up ($${info.spentUsd} of $${info.capUsd}), so work now waits for the subscription limit to reset (or, for a ticket you name, uses OpenRouter). Nothing to do unless you want more: raise BULLPEN_API_CREDIT_MONTHLY_USD.`;
}

/**
 * The supervisor's `onOverflowCap` callback. The supervisor calls it once per local month (when it logs
 * the `overflow_cap` event), so the `question` notice goes out once per month. Failures reach `onError`.
 */
export function overflowCapHandler(notify: (notice: Notice) => Promise<unknown>, onError: (error: unknown) => void): (info: OverflowCapInfo) => void {
  return (info) => {
    const notice: Notice = { kind: 'question', text: overflowCapNotice(info) };
    Promise.resolve().then(() => notify(notice)).catch(onError);
  };
}
