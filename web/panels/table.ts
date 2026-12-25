import { el } from '../escape.js';
import type { Child } from '../escape.js';

export function renderTable(headers: readonly string[], rows: ReadonlyArray<readonly Child[]>): HTMLTableElement {
  const head = el('thead', {}, [el('tr', {}, headers.map((header) => el('th', { text: header })))]);
  const body = el('tbody', {}, rows.map((cells) => el('tr', {}, cells.map((cell, column) => el('td', { attrs: { 'data-label': headers[column] ?? '' } }, [cell])))));
  return el('table', { className: 'data-table' }, [head, body]);
}

export function emptyNote(text: string): HTMLElement {
  return el('p', { className: 'empty', text });
}

export function section(title: string, content: Child): HTMLElement {
  return el('section', { className: 'tab-section' }, [el('h3', { text: title }), content]);
}

export function badge(text: string, modifier: string): HTMLElement {
  return el('span', { className: `badge badge--${modifier}`, text });
}
