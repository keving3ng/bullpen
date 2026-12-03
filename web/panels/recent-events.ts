import { el, replaceContent } from '../escape.js';
import type { WebEvent } from '../events.js';
import { formatTime, summarizePayload } from '../format.js';

/** Events shown in the "Now / recent events" column. */
export const RECENT_EVENTS_SHOWN = 50;
/** Event kinds with their own row style. The kind is never put into a class name directly. */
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

/** The row's style class for an event kind: a known kind's own class, anything else `event--other`. */
export function eventKindClass(kind: string): string {
  return KIND_CLASSES.get(kind) ?? OTHER_KIND_CLASS;
}

/** One event line: time, actor, kind, project/ticket, and the payload's gist, all as text. */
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

/** Renders the newest events, newest first, into `container`. */
export function renderRecentEvents(container: HTMLElement, events: readonly WebEvent[]): void {
  if (events.length === 0) {
    replaceContent(container, [el('p', { className: 'empty', text: 'No events yet.' })]);
    return;
  }
  replaceContent(container, [el('ol', { className: 'event-list' }, events.map(renderEventRow))]);
}
