import { el } from '../escape.js';
import { formatEpochSeconds, formatPercent, formatTime } from '../format.js';
import { isRecord, numberField, recordField, recordsField, stringField } from '../read.js';
import type { JsonRecord } from '../read.js';
import { emptyNote, renderTable, section } from './table.js';

const WINDOW_HEADERS = ['Window', 'Used', 'Status', 'Resets', 'Observed', 'Source'];
const CHATGPT_LIMIT_HEADERS = ['Window', 'Used', 'Resets'];
const CHATGPT_WEEK_HEADERS = ['Reset', 'Used', 'Left unused'];
const CLAUDE_USAGE_HEADERS = ['Ticket', 'Sessions', 'Tokens in', 'Tokens out', 'Cost (est.)'];
const CLAUDE_USAGE_TITLE = 'Claude usage by ticket, last 7 days';
const COMPACT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

function tokens(...values: Array<number | undefined>): string {
  return COMPACT.format(values.reduce<number>((sum, value) => sum + (value ?? 0), 0));
}

function claudeUsageSection(data: JsonRecord): HTMLElement {
  const rows = recordsField(data, 'claudeUsage').map((row) => {
    const usd = numberField(row, 'estimatedCostUsd');
    return [
      stringField(row, 'ticket') === 'unattributed' ? 'Unattributed' : stringField(row, 'ticket'),
      String(numberField(row, 'sessions') ?? ''),
      tokens(numberField(row, 'inputTokens'), numberField(row, 'cacheReadTokens'), numberField(row, 'cacheWriteTokens')),
      tokens(numberField(row, 'outputTokens')),
      usd === undefined ? '' : `~$${usd.toFixed(2)}`,
    ];
  });
  if (rows.length === 0) return section(CLAUDE_USAGE_TITLE, emptyNote('No Claude usage recorded yet.'));
  const unmeasured = recordsField(data, 'claudeUsage').reduce((sum, row) => sum + (numberField(row, 'unmeasuredRows') ?? 0), 0);
  const rowsAre = unmeasured === 1 ? 'usage row is' : 'usage rows are';
  const note = unmeasured === 0 ? [] : [el('p', { text: `${unmeasured} ${rowsAre} missing some counts (a row is one ticket session, or one turn of Unattributed work): still running, stopped early, or Claude could not report them (usage_unknown). The missing part is left out, not counted as zero.` })];
  return section(CLAUDE_USAGE_TITLE, el('div', {}, [renderTable(CLAUDE_USAGE_HEADERS, rows), ...note]));
}

function pauseLine(pausedUntil: number | undefined, reason: string): HTMLElement {
  if (pausedUntil === undefined) return el('p', { text: 'Not paused.' });
  const why = reason.length > 0 ? ` (${reason})` : '';
  return el('p', { className: 'warn-text', text: `Paused until ${formatEpochSeconds(pausedUntil)}${why}` });
}

function apiCreditLines(data: JsonRecord): HTMLElement[] {
  const credit = recordField(data, 'apiCredit');
  const window = recordField(credit, 'window');
  const spent = numberField(credit, 'spentUsd');
  const cap = numberField(credit, 'capUsd');
  if (spent === undefined || cap === undefined) return [];
  return [el('p', { text: `API credit: $${spent.toFixed(2)} of $${cap.toFixed(2)}, ${stringField(window, 'from')} to ${stringField(window, 'to')}` })];
}

function liveSettingsLines(data: JsonRecord): HTMLElement[] {
  const settings = stringField(data, 'liveSettings');
  if (settings === '') return [];
  return [el('p', { className: 'live-settings', text: settings }), el('p', { className: 'muted', text: 'Change these from Telegram with /sprint, /runlimit, /beckwith, /pause or /resume.' })];
}

function wholePercent(value: number | undefined): string {
  return value === undefined ? 'Not measured' : `${Math.round(value)}%`;
}

function chatgptLimits(limits: JsonRecord): HTMLElement {
  if (stringField(limits, 'readAt') === '') return emptyNote('No ChatGPT readings yet.');
  const row = (label: string, key: string): string[] => {
    const limit = recordField(limits, key);
    const used = limits[`${key}Reset`] === true ? 'Reset since the last reading' : wholePercent(numberField(limit, 'usedPercent'));
    return [label, used, formatTime(stringField(limit, 'resetsAt'))];
  };
  const old = limits['stale'] === true ? ' This is old: the ChatGPT job is off, paused or cannot read its meter.' : '';
  return el('div', {}, [
    renderTable(CHATGPT_LIMIT_HEADERS, [row('Five hours', 'fiveHour'), row('Week', 'week')]),
    el('p', { className: old === '' ? 'muted' : 'warn-text', text: `Last read ${formatTime(stringField(limits, 'readAt'))}.${old}` }),
  ]);
}

function chatgptSections(data: JsonRecord): HTMLElement[] {
  const meter = recordField(data, 'chatgpt');
  const weeks = recordsField(meter, 'weeks');
  const rows = weeks.map((week) => {
    const unused = numberField(week, 'unusedPoints');
    return [formatTime(stringField(week, 'resetAt')), wholePercent(numberField(week, 'usedPercent')), unused === undefined ? 'Not measured' : `${Math.round(unused)} points`];
  });
  const note = el('p', { className: 'muted', text: `Unused points include the ${numberField(weeks[0] ?? {}, 'heldBackPoints') ?? 0} always held back. Not measured means no reading close enough to the reset.` });
  return [
    section('ChatGPT limits, separate from Claude', chatgptLimits(recordField(meter, 'limits'))),
    section('ChatGPT usage by week', rows.length === 0 ? emptyNote('No ChatGPT week has ended yet.') : el('div', {}, [renderTable(CHATGPT_WEEK_HEADERS, rows), note])),
  ];
}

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
    ...liveSettingsLines(data),
    pauseLine(numberField(data, 'pausedUntil'), stringField(data, 'pauseReason')),
    ...apiCreditLines(data),
    section('Windows', windows.length === 0 ? emptyNote('No readings yet.') : renderTable(WINDOW_HEADERS, windows)),
    ...chatgptSections(data),
    claudeUsageSection(data),
  ]);
}
