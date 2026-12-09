import { el } from '../escape.js';
import type { Child } from '../escape.js';
import { formatTime } from '../format.js';
import { asRecords, booleanField, numberField, stringField } from '../read.js';
import type { JsonRecord } from '../read.js';
import { badge, emptyNote, renderTable } from './table.js';

const HEADERS = ['#', 'Kind', 'State', 'Text', 'Created'];
/** Shown on a directive whose text is Leon's (a proposed or revoked standing rule), not Kevin's. */
const SIGN_IN_FOR_TEXT = '(sign in to read)';
export const UNTRUSTED_LABEL = 'untrusted: Leon\'s text';

function stateCell(directive: JsonRecord): HTMLElement {
  const active = booleanField(directive, 'active');
  const urgent = booleanField(directive, 'urgent') ? ' · urgent' : '';
  return badge(`${active ? 'active' : 'inactive'}${urgent}`, active ? 'ok' : 'muted');
}

function textCell(directive: JsonRecord): HTMLElement {
  const children: Child[] = [];
  if (booleanField(directive, 'untrusted')) children.push(badge(UNTRUSTED_LABEL, 'warn'));
  children.push(el('span', { className: 'directive-text', text: stringField(directive, 'text') || SIGN_IN_FOR_TEXT }));
  const className = booleanField(directive, 'untrusted') ? 'untrusted' : '';
  return el('div', { className }, children);
}

/** The Directives tab: every directive, with Leon-authored ones marked untrusted. */
export function renderDirectives(data: unknown): HTMLElement {
  const directives = asRecords(data);
  if (directives.length === 0) return emptyNote('No directives.');
  const rows = directives.map((directive) => [
    String(numberField(directive, 'id') ?? ''),
    stringField(directive, 'kind'),
    stateCell(directive),
    textCell(directive),
    formatTime(stringField(directive, 'createdAt')),
  ]);
  return renderTable(HEADERS, rows);
}
