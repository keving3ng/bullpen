import type { OverflowCapInfo } from '../coordinator/supervisor.js';
import { plainTitle } from '../store/ticket-summaries.js';
import type { Notice } from './notifier.js';

export function ruleFiredNotice(directiveId: number, project: string, ticket: string, title: string, codePrefixes: readonly string[]): string {
  const name = plainTitle(title, ticket, codePrefixes);
  const work = name === '' ? 'a ticket with no title' : `“${name}”`;
  return `Standing rule #${directiveId} started work on ${project}: ${work}. Nothing for you to do.`;
}

export function overflowCapNotice(info: OverflowCapInfo): string {
  if (info.provider === 'openrouter') {
    return `This month's OpenRouter budget is used up ($${info.spentUsd} of $${info.capUsd}), so tickets you name now wait for the subscription limit to reset. Nothing to do unless you want more: raise BULLPEN_OPENROUTER_MONTHLY_USD.`;
  }
  const reserved = info.reservedUsd === undefined ? '' : ` Another $${info.reservedUsd} is kept for essential work.`;
  return `This month's API credit budget is used up ($${info.spentUsd} of $${info.capUsd}), so work now waits for the subscription limit to reset (or, for a ticket you name, uses OpenRouter). Nothing to do unless you want more: raise BULLPEN_API_CREDIT_MONTHLY_USD.${reserved}`;
}

export function overflowCapHandler(notify: (notice: Notice) => Promise<unknown>, onError: (error: unknown) => void): (info: OverflowCapInfo) => void {
  return (info) => {
    const notice: Notice = { kind: 'question', text: overflowCapNotice(info) };
    Promise.resolve().then(() => notify(notice)).catch(onError);
  };
}
