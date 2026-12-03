import { el, replaceContent } from '../escape.js';
import type { WebEvent } from '../events.js';
import { formatTime, summarizePayload } from '../format.js';

/** Events shown in the "Now / recent events" column. */
export const RECENT_EVENTS_SHOWN = 50;

/** One event line: time, actor, kind, project/ticket, and the payload's gist, all as text. */
export function renderEventRow(event: WebEvent): HTMLElement {
  const where = [event.project, event.ticket].filter((part) => part.length > 0).join(' · ');
  return el('li', { className: `event event--${event.kind}` }, [
    el('div', { className: 'event-meta' }, [
      el('time', { text: formatTime(event.ts) }),
      el('span', { className: 'event-actor', text: event.actor }),
      el('span', { className: 'event-kind', text: event.kind }),
      el('span', { className: 'event-where', text: where }),
    ]),
    el('div', { className: 'event-text', text: summarizePayload(event.payload) }),
  ]);
}

/** Renders the newest events, newest first, into `container`. */
export function renderRecentEvents(container: HTMLElement, events: readonly WebEvent[]): void {
  if (events.length === 0) {
    replaceContent(container, [el('p', { className: 'empty', text: 'No events yet.' })]);
    return;
  }
  replaceContent(container, [el('ol', { className: 'event-list' }, events.map(renderEventRow))]);
}
