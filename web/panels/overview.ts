import { el } from '../escape.js';
import type { Child } from '../escape.js';
import { isRecord, recordsField, stringField } from '../read.js';
import type { JsonRecord } from '../read.js';
import { emptyNote, section } from './table.js';

/**
 * BULLPEN-125: Kevin's front page, from /api/overview. Everything shown is already plain words from the server (no run
 * ids, event kinds or JSON); a link is shown as text, never as an anchor, like all untrusted text on this page.
 */

function projectLine(project: string, line: string): string {
  return project === '' ? line : `${project}: ${line}`;
}

function listOrEmpty(items: readonly Child[], empty: string): HTMLElement {
  return items.length === 0 ? emptyNote(empty) : el('ul', { className: 'plain-list' }, items.map((item) => el('li', {}, [item])));
}

function runningItem(item: JsonRecord): Child {
  return el('span', {}, [el('strong', { text: projectLine(stringField(item, 'project'), stringField(item, 'line')) }), el('span', { className: 'muted', text: ` (${stringField(item, 'since')})` })]);
}

function doneItem(item: JsonRecord): Child {
  const link = stringField(item, 'link');
  const meta = `${stringField(item, 'project')} · ${stringField(item, 'when')}`;
  return el('article', { className: 'writeup' }, [
    el('p', { className: 'muted', text: meta }),
    el('p', { text: stringField(item, 'text') }),
    ...(link === '' ? [] : [el('p', { className: 'muted', text: `Live: ${link}` })]),
  ]);
}

function noteItem(item: JsonRecord): Child {
  return el('span', {}, [el('strong', { text: projectLine(stringField(item, 'project'), stringField(item, 'line')) }), el('span', { text: ` — ${stringField(item, 'note')}` })]);
}

/** The front page: what is running, what finished today, what waits on Kevin, what is stuck, and the usage line. */
export function renderOverview(data: unknown): HTMLElement {
  if (!isRecord(data)) return emptyNote('Nothing to show yet.');
  const pacer = stringField(data, 'pacer');
  return el('div', { className: 'overview' }, [
    ...(pacer === '' ? [] : [el('p', { className: 'pacer', text: pacer })]),
    section("What's happening now", listOrEmpty(recordsField(data, 'now').map(runningItem), 'Nothing is running right now.')),
    section('Done today', listOrEmpty(recordsField(data, 'done').map(doneItem), 'Nothing finished today yet.')),
    section('Waiting on you', listOrEmpty(recordsField(data, 'waiting').map(noteItem), 'Nothing needs you.')),
    section('Stuck', listOrEmpty(recordsField(data, 'stuck').map(noteItem), 'Nothing is stuck.')),
  ]);
}
