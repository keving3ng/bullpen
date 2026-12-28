import { displayText } from './escape.js';
import type { JsonRecord } from './read.js';

const SUMMARY_KEYS = ['text', 'message', 'reason', 'title', 'status', 'outcome', 'stage'] as const;
const MAX_SUMMARY_CHARS = 240;
const ELLIPSIS = '…';
const EPOCH_SECONDS_TO_MS = 1_000;
const FRACTION_TO_PERCENT = 100;

export function formatTime(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const sameDay = at.toDateString() === new Date().toDateString();
  if (sameDay) return at.toLocaleTimeString();
  return at.toLocaleString();
}

export function formatEpochSeconds(seconds: number | undefined): string {
  if (seconds === undefined) return '';
  return new Date(seconds * EPOCH_SECONDS_TO_MS).toLocaleString();
}

export function truncate(text: string, maxChars: number = MAX_SUMMARY_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}${ELLIPSIS}`;
}

function withoutCallIds(payload: JsonRecord): JsonRecord {
  if (payload['callId'] === undefined) return payload;
  return Object.fromEntries(Object.entries(payload).filter(([key]) => key !== 'callId' && key !== 'runId'));
}

export function summarizePayload(payload: JsonRecord): string {
  for (const key of SUMMARY_KEYS) {
    const value = payload[key];
    if (typeof value === 'string' && value.length > 0) return truncate(value);
  }
  return truncate(displayText(withoutCallIds(payload)));
}

export function formatPercent(utilization: number | undefined): string {
  if (utilization === undefined) return '';
  return `${Math.round(utilization * FRACTION_TO_PERCENT)}%`;
}
