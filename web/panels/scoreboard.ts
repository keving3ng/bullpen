import { el } from '../escape.js';
import { isRecord, numberField, recordField, recordsField, stringField } from '../read.js';
import type { JsonRecord } from '../read.js';
import { emptyNote, renderTable } from './table.js';

/**
 * BULLPEN-96: the four weekly numbers from /api/history (newest week first), short and with no commentary. A number
 * the record cannot give reads "unknown", never 0.
 */

const HEADERS = ['Week', 'Shipped', 'Idea to live', 'Waiting on Kevin', 'Needed rework', 'Claude per change'];
const UNKNOWN = 'unknown';
const HOURS_PER_DAY = 24;
/** Under two days reads in hours; from two days, in days. */
const DAYS_FROM_HOURS = 48;
const PERCENT = 100;
const COST_DECIMALS = 2;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A measure's value, or undefined when it is unknown or missing. */
function valueOf(week: JsonRecord, key: string): number | undefined {
  return numberField(recordField(week, key), 'value');
}

function duration(hours: number | undefined): string {
  if (hours === undefined) return UNKNOWN;
  if (hours < DAYS_FROM_HOURS) return `${Math.round(hours * 10) / 10} h`;
  return `${Math.round((hours / HOURS_PER_DAY) * 10) / 10} d`;
}

function share(fraction: number | undefined): string {
  return fraction === undefined ? UNKNOWN : `${Math.round(fraction * PERCENT)}%`;
}

function dollars(usd: number | undefined): string {
  return usd === undefined ? UNKNOWN : `$${usd.toFixed(COST_DECIMALS)}`;
}

/** "Dec 8" from "2026-12-08"; the raw text when it does not parse. */
function shortDay(day: string): string {
  const match = /^\d{4}-(\d{2})-(\d{2})$/.exec(day);
  const month = match === null ? undefined : MONTHS[Number(match[1]) - 1];
  return match === null || month === undefined ? day : `${month} ${Number(match[2])}`;
}

function weekRow(week: JsonRecord): string[] {
  const shipped = numberField(week, 'shipped') ?? 0;
  const none = shipped === 0;
  return [
    `${shortDay(stringField(week, 'from'))} – ${shortDay(stringField(week, 'to'))}`,
    String(shipped),
    none ? '–' : duration(valueOf(week, 'idea_to_live_hours')),
    none ? '–' : duration(valueOf(week, 'waiting_on_kevin_hours_per_change')),
    none ? '–' : share(valueOf(week, 'reworked_share')),
    none ? '–' : dollars(valueOf(week, 'claude_cost_usd_per_change')),
  ];
}

/** The scoreboard table, one row per week. */
export function renderScoreboard(data: unknown): HTMLElement {
  const weeks = isRecord(data) ? recordsField(data, 'weeks') : [];
  if (weeks.length === 0) return emptyNote('Nothing shipped yet.');
  return renderTable(HEADERS, weeks.map(weekRow));
}
