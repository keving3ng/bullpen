import { el } from '../escape.js';
import { formatTime } from '../format.js';
import { isRecord, numberField, recordsField, stringField } from '../read.js';
import { badge, emptyNote, renderTable } from './table.js';

const HEADERS = ['Service', 'Status', 'Consecutive failures'];
const STATUS_MODIFIERS = new Map<string, string>([
  ['ok', 'ok'],
  ['unhealthy', 'bad'],
  ['check_failing', 'warn'],
  ['unknown', 'muted'],
]);

/** The Services tab: last known Keg health per service, from the heartbeat state. */
export function renderServices(data: unknown): HTMLElement {
  if (!isRecord(data)) return emptyNote('No service data.');
  const services = recordsField(data, 'services');
  const at = stringField(data, 'at');
  const asOf = el('p', { className: 'as-of', text: at.length > 0 ? `As of the heartbeat at ${formatTime(at)}` : 'No heartbeat yet.' });
  if (services.length === 0) return el('div', {}, [asOf, emptyNote('No health-checked services.')]);
  const rows = services.map((service) => {
    const status = stringField(service, 'status');
    return [stringField(service, 'service'), badge(status, STATUS_MODIFIERS.get(status) ?? 'muted'), String(numberField(service, 'consecutiveFailures') ?? 0)];
  });
  return el('div', {}, [asOf, renderTable(HEADERS, rows)]);
}
