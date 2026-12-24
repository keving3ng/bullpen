import { el } from '../escape.js';
import { formatEpochSeconds, formatPercent, formatTime } from '../format.js';
import { isRecord, numberField, recordField, recordsField, stringField } from '../read.js';
import type { JsonRecord } from '../read.js';
import { emptyNote, renderTable, section } from './table.js';

const WINDOW_HEADERS = ['Window', 'Used', 'Status', 'Resets', 'Observed', 'Source'];
/**
 * BULLPEN-219: the dollars are list-price estimates, never a bill: the header says so and each amount starts with "~".
 * Tokens in counts input plus cache reads and writes; five narrow columns keep the cost on screen at phone width.
 */
const CLAUDE_USAGE_HEADERS = ['Ticket', 'Sessions', 'Tokens in', 'Tokens out', 'Cost (est.)'];
const CLAUDE_USAGE_TITLE = 'Claude usage by ticket, last 7 days';
const COMPACT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

function tokens(...values: Array<number | undefined>): string {
  return COMPACT.format(values.reduce<number>((sum, value) => sum + (value ?? 0), 0));
}

/** BULLPEN-219: per-ticket Claude usage; `unattributed` is work with no ticket (Leon's chat, triage, the audit). */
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
  // A row with an unknown count (still running, stopped before Claude reported its usage, or a usage_unknown turn) is
  // left out of the sums, never shown as zero. Rows are one per session for a ticket and one per turn for no-ticket work.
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

/** BULLPEN-171: the API credit's spend against its cap over its monthly window (which starts on its reset day). */
function apiCreditLines(data: JsonRecord): HTMLElement[] {
  const credit = recordField(data, 'apiCredit');
  const window = recordField(credit, 'window');
  const spent = numberField(credit, 'spentUsd');
  const cap = numberField(credit, 'capUsd');
  if (spent === undefined || cap === undefined) return [];
  return [el('p', { text: `API credit: $${spent.toFixed(2)} of $${cap.toFixed(2)}, ${stringField(window, 'from')} to ${stringField(window, 'to')}` })];
}

/** BULLPEN-428: Kevin's live sprint and run limit settings, read-only here: only his Telegram commands change them. */
function liveSettingsLines(data: JsonRecord): HTMLElement[] {
  const settings = stringField(data, 'liveSettings');
  if (settings === '') return [];
  return [el('p', { className: 'live-settings', text: settings }), el('p', { className: 'muted', text: 'Change these from Telegram with /sprint, /runlimit, /pause or /resume.' })];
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
    ...liveSettingsLines(data),
    pauseLine(numberField(data, 'pausedUntil'), stringField(data, 'pauseReason')),
    ...apiCreditLines(data),
    section('Windows', windows.length === 0 ? emptyNote('No readings yet.') : renderTable(WINDOW_HEADERS, windows)),
    claudeUsageSection(data),
  ]);
}
