import { el, replaceContent } from '../escape.js';
import type { WebEvent } from '../events.js';
import { formatTime, summarizePayload } from '../format.js';

export const RECENT_EVENTS_SHOWN = 50;
const KIND_CLASSES = new Map<string, string>([
  ['message', 'event--message'],
  ['dispatch', 'event--dispatch'],
  ['deploy', 'event--deploy'],
  ['health', 'event--health'],
  ['done', 'event--done'],
  ['blocked', 'event--blocked'],
  ['stuck', 'event--stuck'],
  ['error', 'event--error'],
]);
const OTHER_KIND_CLASS = 'event--other';

export function eventKindClass(kind: string): string {
  return KIND_CLASSES.get(kind) ?? OTHER_KIND_CLASS;
}

export function renderEventRow(event: WebEvent): HTMLElement {
  const where = [event.project, event.ticket].filter((part) => part.length > 0).join(' · ');
  return el('li', { className: `event ${eventKindClass(event.kind)}` }, [
    el('div', { className: 'event-meta' }, [
      el('time', { text: formatTime(event.ts) }),
      el('span', { className: 'event-actor', text: event.actor }),
      el('span', { className: 'event-kind', text: event.kind }),
      el('span', { className: 'event-where', text: where }),
    ]),
    el('div', { className: 'event-text', text: summarizePayload(event.payload) }),
  ]);
}

export function renderRecentEvents(container: HTMLElement, events: readonly WebEvent[]): void {
  if (events.length === 0) {
    replaceContent(container, [el('p', { className: 'empty', text: 'No events yet.' })]);
    return;
  }
  replaceContent(container, [el('ol', { className: 'event-list' }, events.map(renderEventRow))]);
}
