import { el } from '../escape.js';
import { formatEpochSeconds, formatPercent, formatTime } from '../format.js';
import { isRecord, numberField, recordField, recordsField, stringField } from '../read.js';
import type { JsonRecord } from '../read.js';
import { emptyNote, renderTable, section } from './table.js';

const WINDOW_HEADERS = ['Window', 'Used', 'Status', 'Resets', 'Observed', 'Source'];

function pauseLine(pausedUntil: number | undefined, reason: string): HTMLElement {
  if (pausedUntil === undefined) return el('p', { text: 'Not paused.' });
  const why = reason.length > 0 ? ` (${reason})` : '';
  return el('p', { className: 'warn-text', text: `Paused until ${formatEpochSeconds(pausedUntil)}${why}` });
}

/** BULLPEN-171: the API credit's spend against its cap over its monthly window (which starts on its reset day). */
function apiCreditLines(data: JsonRecord): HTMLElement[] {
  const credit = recordField(data, 'apiCredit');
  const window = recordField(credit, 'window');
  const spent = numberField(credit, 'spentUsd');
  const cap = numberField(credit, 'capUsd');
  if (spent === undefined || cap === undefined) return [];
  return [el('p', { text: `API credit: $${spent.toFixed(2)} of $${cap.toFixed(2)}, ${stringField(window, 'from')} to ${stringField(window, 'to')}` })];
}

/** The Usage tab: the pacer's band, pause and latest window readings. */
export function renderUsage(data: unknown): HTMLElement {
  if (!isRecord(data)) return emptyNote('No usage data.');
  const windows = recordsField(data, 'windows').map((reading) => [
    stringField(reading, 'window'),
    formatPercent(numberField(reading, 'utilization')),
    stringField(reading, 'status'),
    formatEpochSeconds(numberField(reading, 'resetsAt')),
    formatTime(stringField(reading, 'observedAt')),
    stringField(reading, 'source'),
  ]);
  return el('div', {}, [
    el('p', { text: `Band: ${stringField(data, 'band')}` }),
    pauseLine(numberField(data, 'pausedUntil'), stringField(data, 'pauseReason')),
    ...apiCreditLines(data),
    section('Windows', windows.length === 0 ? emptyNote('No readings yet.') : renderTable(WINDOW_HEADERS, windows)),
  ]);
}
