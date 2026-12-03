import { el } from '../escape.js';
import { formatTime } from '../format.js';
import { isRecord, numberField, recordsField, stringField, stringsField } from '../read.js';
import { emptyNote, renderTable, section } from './table.js';

const READY_HEADERS = ['Ticket', 'Project', 'Title', 'Priority', 'Verdict', 'Reason'];
const ENDED_BAD_HEADERS = ['Run', 'Status'];

function asOf(at: string): HTMLElement {
  return el('p', { className: 'as-of', text: at.length > 0 ? `As of the heartbeat at ${formatTime(at)}` : 'No heartbeat yet.' });
}

/** The Queue tab: the Ready candidates, stuck runs and badly ended runs from the last heartbeat snapshot. */
export function renderQueue(data: unknown): HTMLElement {
  if (!isRecord(data)) return emptyNote('No queue data.');
  const ready = recordsField(data, 'ready').map((item) => [
    stringField(item, 'ticket'),
    stringField(item, 'project'),
    stringField(item, 'title'),
    String(numberField(item, 'priority') ?? ''),
    stringField(item, 'verdict'),
    stringField(item, 'reason'),
  ]);
  const stuck = stringsField(data, 'stuck');
  const endedBad = recordsField(data, 'endedBad').map((item) => [stringField(item, 'runId'), stringField(item, 'status')]);
  return el('div', {}, [
    asOf(stringField(data, 'at')),
    section('Ready', ready.length === 0 ? emptyNote('Nothing is Ready.') : renderTable(READY_HEADERS, ready)),
    section('Stuck', stuck.length === 0 ? emptyNote('No stuck runs.') : el('ul', {}, stuck.map((runId) => el('li', { text: runId })))),
    section('Ended badly', endedBad.length === 0 ? emptyNote('None since the last full heartbeat.') : renderTable(ENDED_BAD_HEADERS, endedBad)),
  ]);
}
