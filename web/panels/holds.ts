import { formatTime } from '../format.js';
import { asRecords, stringField } from '../read.js';
import { emptyNote, renderTable } from './table.js';

const HEADERS = ['Ticket', 'Reason', 'Set by', 'Set at', 'Until'];
const UNTIL_RELEASED = 'until released';

/** The Holds tab: the ticket holds in force. */
export function renderHolds(data: unknown): HTMLElement {
  const holds = asRecords(data);
  if (holds.length === 0) return emptyNote('No holds in force.');
  const rows = holds.map((hold) => {
    const until = stringField(hold, 'untilIso');
    return [stringField(hold, 'ticket'), stringField(hold, 'reason'), stringField(hold, 'setBy'), formatTime(stringField(hold, 'setAt')), until.length > 0 ? formatTime(until) : UNTIL_RELEASED];
  });
  return renderTable(HEADERS, rows);
}
