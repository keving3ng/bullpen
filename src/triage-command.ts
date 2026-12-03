import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from './store/events.js';
import { findBuiltinJob, setJobActive, TRIAGE_JOB_NAME } from './store/jobs.js';
import type { Redactor } from './store/redact.js';

/**
 * Kevin's `/triage on` and `/triage off`: resume or pause Tess's backlog-triage job. Exact text only;
 * the owner-command router sends any other `/triage...` the syntax reply. Leon can only pause (pause_triage).
 */

const TRIAGE_COMMAND_PATTERN = /^\/triage (on|off)$/;
const TRIAGE_KIND = 'triage';
const KEVIN_ACTOR = 'kevin';
export const TRIAGE_SYNTAX_REPLY = 'Use exactly /triage on or /triage off.';
const NO_JOB_REPLY = 'There is no backlog-triage job, so nothing changed.';

type TriageSwitch = 'on' | 'off';

function parseSwitch(text: string): TriageSwitch | undefined {
  const word = TRIAGE_COMMAND_PATTERN.exec(text)?.[1];
  if (word === 'on' || word === 'off') return word;
  return undefined;
}

function alreadyReply(wanted: TriageSwitch): string {
  return wanted === 'on' ? 'Backlog triage is already on.' : 'Backlog triage is already off.';
}

function changedReply(wanted: TriageSwitch, schedule: string): string {
  if (wanted === 'on') return `Backlog triage is on: Tess triages the backlog ${schedule}.`;
  return 'Backlog triage is off. Reply /triage on to resume it.';
}

function switchTriage(db: DatabaseSync, redactor: Redactor, wanted: TriageSwitch): string {
  const job = findBuiltinJob(db, TRIAGE_JOB_NAME, TRIAGE_KIND);
  if (job === undefined) return NO_JOB_REPLY;
  const active = wanted === 'on';
  if (job.active === active) return alreadyReply(wanted);
  setJobActive(db, job.id, active);
  appendEvent(db, redactor, { actor: KEVIN_ACTOR, kind: 'answer', payload: { command: `triage_${wanted}` } });
  return changedReply(wanted, job.schedule);
}

/** The reply to `/triage on` or `/triage off`, or undefined when `text` is not exactly one of them. */
export function handleTriageCommand(db: DatabaseSync, redactor: Redactor, text: string): string | undefined {
  const wanted = parseSwitch(text);
  if (wanted === undefined) return undefined;
  return switchTriage(db, redactor, wanted);
}
