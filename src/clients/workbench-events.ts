import { isRecord } from '../errors.js';
import { epochSecondsField, WorkbenchError } from './workbench.js';

const REQUEST_TIMEOUT_MS = 15_000;
const STATUS_BAD_RESPONSE = 502;

export interface TicketEvent {
  kind: string;
  body: string;
  createdAt: number | undefined;
}

export type TicketEventReader = (ticket: string) => Promise<TicketEvent[]>;

function eventFromJson(raw: unknown): TicketEvent {
  const record = isRecord(raw) ? raw : {};
  const { kind, body } = record;
  return { kind: typeof kind === 'string' ? kind : '', body: typeof body === 'string' ? body : '', createdAt: epochSecondsField(record['created_at']) };
}

export function createTicketEventReader(opts: { baseUrl: string; agent: string; fetch: typeof fetch; token: string | undefined }): TicketEventReader {
  return async (ticket) => {
    const response = await opts.fetch(`${opts.baseUrl.replace(/\/+$/, '')}/api/tasks/${encodeURIComponent(ticket)}?events=full`, {
      headers: { 'X-Agent': opts.agent, ...(opts.token === undefined || opts.token === '' ? {} : { Authorization: `Bearer ${opts.token}` }) },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new WorkbenchError(`workbench could not read the events of ${ticket}: HTTP ${response.status}`, response.status);
    const payload: unknown = await response.json();
    const events = isRecord(payload) ? payload['events'] : undefined;
    if (!Array.isArray(events)) throw new WorkbenchError(`workbench ticket ${ticket} had no events`, STATUS_BAD_RESPONSE);
    return events.map(eventFromJson);
  };
}
