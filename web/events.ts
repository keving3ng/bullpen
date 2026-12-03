import { isRecord, numberField, recordField, stringField } from './read.js';
import type { JsonRecord } from './read.js';

/** One event row as the API and the stream send it (see src/store/events.ts StoredEvent). */
export interface WebEvent {
  id: number;
  ts: string;
  actor: string;
  kind: string;
  project: string;
  ticket: string;
  payload: JsonRecord;
}

/** Checks one event from the API or stream; undefined when it has no numeric id. */
export function toWebEvent(value: unknown): WebEvent | undefined {
  if (!isRecord(value)) return undefined;
  const id = numberField(value, 'id');
  if (id === undefined) return undefined;
  return {
    id,
    ts: stringField(value, 'ts'),
    actor: stringField(value, 'actor'),
    kind: stringField(value, 'kind'),
    project: stringField(value, 'project'),
    ticket: stringField(value, 'ticket'),
    payload: recordField(value, 'payload'),
  };
}

/** The events in a list, dropping anything malformed. */
export function toWebEvents(value: unknown): WebEvent[] {
  if (!Array.isArray(value)) return [];
  const events: WebEvent[] = [];
  for (const item of value) {
    const event = toWebEvent(item);
    if (event !== undefined) events.push(event);
  }
  return events;
}
