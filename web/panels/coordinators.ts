import { el } from '../escape.js';
import { formatTime } from '../format.js';
import { isRecord, numberField, recordsField, stringField } from '../read.js';
import type { JsonRecord } from '../read.js';
import { emptyNote, renderTable, section } from './table.js';

export interface CoordinatorRun {
  runId: string;
  project: string;
  ticket: string;
  directive: string;
  status: string;
  server: string;
  startedAt: string;
  endedAt: string;
  outcome: string;
  reason: string;
  active: boolean;
}

export type SelectRun = (run: CoordinatorRun) => void;

const ACTIVE_HEADERS = ['Ticket', 'Project', 'Status', 'Server', 'Directive', 'Started'];
const ENDED_HEADERS = ['Ticket', 'Project', 'Status', 'Server', 'Outcome', 'Ended', 'Reason'];

function directiveText(record: JsonRecord, key: string): string {
  const id = numberField(record, key);
  return id === undefined ? '' : `#${id}`;
}

function toRun(record: JsonRecord, active: boolean): CoordinatorRun {
  return {
    runId: stringField(record, 'runId'),
    project: stringField(record, 'project'),
    ticket: stringField(record, 'ticket'),
    directive: directiveText(record, active ? 'directiveId' : 'directive'),
    status: stringField(record, 'status'),
    server: stringField(record, 'server'),
    startedAt: stringField(record, 'startedAt'),
    endedAt: stringField(record, 'endedAt'),
    outcome: stringField(record, 'outcome'),
    reason: stringField(record, 'reason'),
    active,
  };
}

export function toCoordinatorRuns(data: unknown): { active: CoordinatorRun[]; ended: CoordinatorRun[] } {
  if (!isRecord(data)) return { active: [], ended: [] };
  return {
    active: recordsField(data, 'active').map((record) => toRun(record, true)),
    ended: recordsField(data, 'ended').map((record) => toRun(record, false)),
  };
}

function ticketButton(run: CoordinatorRun, onSelect: SelectRun): HTMLElement {
  const button = el('button', { className: 'link-button', text: run.ticket, attrs: { type: 'button' } });
  button.addEventListener('click', () => onSelect(run));
  return button;
}

function activeTable(runs: readonly CoordinatorRun[], onSelect: SelectRun): HTMLElement {
  if (runs.length === 0) return emptyNote('No coordinator is running.');
  const rows = runs.map((run) => [ticketButton(run, onSelect), run.project, run.status, run.server, run.directive, formatTime(run.startedAt)]);
  return renderTable(ACTIVE_HEADERS, rows);
}

function endedTable(runs: readonly CoordinatorRun[], onSelect: SelectRun): HTMLElement {
  if (runs.length === 0) return emptyNote('No ended runs yet.');
  const rows = runs.map((run) => [ticketButton(run, onSelect), run.project, run.status, run.server, run.outcome, formatTime(run.endedAt), run.reason]);
  return renderTable(ENDED_HEADERS, rows);
}

export function renderCoordinators(data: unknown, onSelect: SelectRun): HTMLElement {
  const runs = toCoordinatorRuns(data);
  return el('div', {}, [section('Running', activeTable(runs.active, onSelect)), section('Recently ended', endedTable(runs.ended, onSelect))]);
}
