import { el } from '../escape.js';
import { formatTime } from '../format.js';
import { isRecord, numberField, recordField, recordsField, stringField } from '../read.js';
import type { JsonRecord } from '../read.js';
import { emptyNote, renderTable } from './table.js';

const KINDS = ['waiting', 'computing', 'unmeasured'] as const;
type Kind = (typeof KINDS)[number];
const KIND_WORDS: Record<Kind, string> = { waiting: 'Waiting', computing: 'Computing', unmeasured: 'Not measured' };
const PROFILE_WORDS = new Map<string, string>([
  ['yes', 'A processor profile is worth taking.'],
  ['no', 'A processor profile is not worth taking.'],
  ['unknown', 'Cannot say yet whether a processor profile is worth taking.'],
]);
const LOOP_HEADERS = ['Step', 'Times', 'Typical', 'Longest', 'Total', 'Processor, at most'];
const SECOND_MS = 1000;
const MINUTE_MS = 60_000;
const MINUTES_PER_HOUR = 60;
const PERCENT = 100;

function duration(ms: number): string {
  if (ms < SECOND_MS) return `${Math.round(ms)} ms`;
  if (ms < MINUTE_MS) return `${Math.round(ms / SECOND_MS)} s`;
  const minutes = Math.round(ms / MINUTE_MS);
  return minutes < MINUTES_PER_HOUR ? `${minutes} min` : `${Math.floor(minutes / MINUTES_PER_HOUR)} h ${minutes % MINUTES_PER_HOUR} min`;
}

function ms(record: JsonRecord, key: string): number {
  return numberField(record, key) ?? 0;
}

function stepRow(step: JsonRecord, kind: Kind, trace: JsonRecord): HTMLElement {
  const wholeMs = ms(trace, 'endMs') - ms(trace, 'startMs');
  const stepMs = ms(step, 'endMs') - ms(step, 'startMs');
  const label = stringField(step, 'label');
  const cpuMs = numberField(step, 'cpuMs');
  const title = `${label}: ${duration(stepMs)}, ${formatTime(new Date(ms(step, 'startMs')).toISOString())} to ${formatTime(new Date(ms(step, 'endMs')).toISOString())}${cpuMs === undefined ? '' : `, ${duration(cpuMs)} of processor time`}`;
  const bar = el('div', { className: `trace-bar trace--${kind}` });
  bar.style.left = `${((ms(step, 'startMs') - ms(trace, 'startMs')) / wholeMs) * PERCENT}%`;
  bar.style.width = `${(stepMs / wholeMs) * PERCENT}%`;
  return el('div', { className: 'trace-row', title }, [el('span', { text: label }), el('div', { className: 'trace-track' }, [bar]), el('span', { className: 'trace-time', text: duration(stepMs) })]);
}

function stepGroup(trace: JsonRecord, kind: Kind): HTMLElement[] {
  const steps = recordsField(trace, 'steps').filter((step) => stringField(step, 'kind') === kind);
  return steps.length === 0 ? [] : [el('h4', { className: 'trace-group', text: KIND_WORDS[kind] }), ...steps.map((step) => stepRow(step, kind, trace))];
}

function verdict(view: JsonRecord): HTMLElement {
  return el('p', { className: 'trace-verdict', text: `${PROFILE_WORDS.get(stringField(view, 'profile')) ?? ''} ${stringField(view, 'evidence')}` });
}

function releaseView(trace: JsonRecord): HTMLElement {
  const changes = ms(trace, 'changes');
  const totals = recordField(trace, 'totals');
  const key = KINDS.filter((kind) => ms(totals, kind) > 0).map((kind) => el('span', { className: `trace--${kind}`, text: `${KIND_WORDS[kind]} ${duration(ms(totals, kind))}` }));
  return el('section', { className: 'trace' }, [
    el('h3', { text: `Live ${formatTime(new Date(ms(trace, 'endMs')).toISOString())}: ${changes === 1 ? 'one ticket' : `${changes} tickets`} in ${duration(ms(trace, 'endMs') - ms(trace, 'startMs'))}` }),
    el('p', { className: 'trace-verdict', text: `Largest step: ${stringField(trace, 'largest')}.` }),
    verdict(trace),
    el('div', { className: 'trace-key' }, key),
    ...KINDS.flatMap((kind) => stepGroup(trace, kind)),
  ]);
}

function loopView(loop: JsonRecord): HTMLElement {
  const steps = recordsField(loop, 'steps');
  const shown = steps.filter((step) => ms(step, 'totalMs') * PERCENT >= ms(loop, 'busyMs'));
  const hidden = steps.length - shown.length;
  const rows = shown.map((step) => [stringField(step, 'label'), String(ms(step, 'runs')), ...['medianMs', 'longestMs', 'totalMs', 'cpuMs'].map((key) => duration(ms(step, key)))]);
  const idleMs = Math.max(0, ms(loop, 'windowMs') - ms(loop, 'busyMs'));
  return el('section', { className: 'trace' }, [
    el('h3', { text: `Scheduling, last ${duration(ms(loop, 'windowMs'))}` }),
    el('p', { className: 'trace-verdict', text: `Working ${duration(ms(loop, 'busyMs'))}, of which at most ${duration(ms(loop, 'cpuMs'))} was computing. Between passes ${duration(idleMs)}.` }),
    verdict(loop),
    renderTable(LOOP_HEADERS, rows),
    ...(hidden === 0 ? [] : [el('p', { className: 'muted', text: `${hidden} more ${hidden === 1 ? 'step' : 'steps'} took under 1% each.` })]),
  ]);
}

export function renderTraces(data: unknown): HTMLElement {
  const releases = isRecord(data) ? recordsField(data, 'releases') : [];
  const loop = isRecord(data) && isRecord(data['loop']) ? [loopView(data['loop'])] : [];
  return el('div', {}, [...(releases.length === 0 ? [emptyNote('No release has gone live yet.')] : releases.map(releaseView)), ...loop]);
}
