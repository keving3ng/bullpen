import { displayText } from './escape.js';
import type { JsonRecord } from './read.js';

/** The payload keys that usually carry an event's human-readable gist, in order of preference. */
const SUMMARY_KEYS = ['text', 'message', 'reason', 'title', 'status', 'outcome', 'stage'] as const;
const MAX_SUMMARY_CHARS = 240;
const ELLIPSIS = '…';
const EPOCH_SECONDS_TO_MS = 1_000;
/** Pacer utilization is always a 0–1 fraction (src/usage/readings.ts). */
const FRACTION_TO_PERCENT = 100;

/** A time as local HH:MM:SS (with the date when not today); the raw text when it does not parse. */
export function formatTime(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const sameDay = at.toDateString() === new Date().toDateString();
  if (sameDay) return at.toLocaleTimeString();
  return at.toLocaleString();
}

/** Unix epoch seconds as a local time; '' when absent. */
export function formatEpochSeconds(seconds: number | undefined): string {
  if (seconds === undefined) return '';
  return new Date(seconds * EPOCH_SECONDS_TO_MS).toLocaleString();
}

export function truncate(text: string, maxChars: number = MAX_SUMMARY_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}${ELLIPSIS}`;
}

/** One line for an event payload: its first text-like field, else its JSON, cut to 240 characters. */
export function summarizePayload(payload: JsonRecord): string {
  for (const key of SUMMARY_KEYS) {
    const value = payload[key];
    if (typeof value === 'string' && value.length > 0) return truncate(value);
  }
  return truncate(displayText(payload));
}

/** A 0–1 utilization fraction as a whole percentage. */
export function formatPercent(utilization: number | undefined): string {
  if (utilization === undefined) return '';
  return `${Math.round(utilization * FRACTION_TO_PERCENT)}%`;
}
