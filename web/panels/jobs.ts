import { el } from '../escape.js';
import { formatTime } from '../format.js';
import { asRecords, booleanField, stringField } from '../read.js';
import type { JsonRecord } from '../read.js';
import { emptyNote, renderTable } from './table.js';

const HEADERS = ['Name', 'Kind', 'Schedule', 'Active', 'Approved', 'Last fire', 'Last status', 'Prompt'];
const PROMPT_WITHHELD = '(withheld: needs approval and a sign-in)';

function promptCell(job: JsonRecord): HTMLElement {
  const prompt = job['prompt'];
  if (typeof prompt !== 'string') return el('span', { className: 'muted', text: PROMPT_WITHHELD });
  return el('span', { className: 'prompt', text: prompt });
}

/** The Jobs tab: every scheduled job; an unapproved prompt job's prompt is not sent by the API at all. */
export function renderJobs(data: unknown): HTMLElement {
  const jobs = asRecords(data);
  if (jobs.length === 0) return emptyNote('No jobs.');
  const rows = jobs.map((job) => [
    stringField(job, 'name'),
    stringField(job, 'kind'),
    stringField(job, 'schedule'),
    booleanField(job, 'active') ? 'yes' : 'no',
    booleanField(job, 'approved') ? 'yes' : 'no',
    formatTime(stringField(job, 'lastFireAt')),
    stringField(job, 'lastStatus'),
    promptCell(job),
  ]);
  return renderTable(HEADERS, rows);
}
