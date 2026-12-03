import { el } from '../escape.js';
import type { WebEvent } from '../events.js';
import { formatTime } from '../format.js';
import type { CoordinatorRun } from './coordinators.js';
import { renderEventRow } from './recent-events.js';
import { emptyNote } from './table.js';

/** A coordinator's detail shows this many of its ticket's newest events. */
export const DETAIL_EVENT_COUNT = 10;

function fact(label: string, value: string): HTMLElement[] {
  return [el('dt', { text: label }), el('dd', { text: value })];
}

/** What a coordinator is doing: its ticket and run, then its ticket's last 10 events (newest first). */
export function renderCoordinatorDetail(run: CoordinatorRun, events: readonly WebEvent[]): HTMLElement {
  const facts = el('dl', { className: 'facts' }, [
    ...fact('Project', run.project),
    ...fact('Status', run.status),
    ...fact('Run', run.runId),
    ...fact('Directive', run.directive),
    ...fact('Started', formatTime(run.startedAt)),
    ...fact(run.active ? 'Running' : 'Ended', run.active ? 'yes' : formatTime(run.endedAt)),
  ]);
  const list = events.length === 0 ? emptyNote('No recent events for this ticket in the browser\'s history.') : el('ol', { className: 'event-list' }, events.map(renderEventRow));
  return el('div', { className: 'detail-body' }, [el('h3', { text: run.ticket }), facts, el('h4', { text: `Last ${DETAIL_EVENT_COUNT} events` }), list]);
}
