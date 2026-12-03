import { el } from '../escape.js';
import type { Child } from '../escape.js';

/** A table of text cells (or ready-made nodes); every string becomes a text node. */
export function renderTable(headers: readonly string[], rows: ReadonlyArray<readonly Child[]>): HTMLTableElement {
  const head = el('thead', {}, [el('tr', {}, headers.map((header) => el('th', { text: header })))]);
  const body = el('tbody', {}, rows.map((cells) => el('tr', {}, cells.map((cell) => el('td', {}, [cell])))));
  return el('table', { className: 'data-table' }, [head, body]);
}

/** The muted line shown when a list is empty. */
export function emptyNote(text: string): HTMLElement {
  return el('p', { className: 'empty', text });
}

/** A heading and its content as one block. */
export function section(title: string, content: Child): HTMLElement {
  return el('section', { className: 'tab-section' }, [el('h3', { text: title }), content]);
}

/** A small coloured label, e.g. a status. */
export function badge(text: string, modifier: string): HTMLElement {
  return el('span', { className: `badge badge--${modifier}`, text });
}
