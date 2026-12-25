import type { DatabaseSync } from 'node:sqlite';
import { getDirective } from './directives.js';
import type { Job } from './store/jobs.js';

const PROMPT_JOB_KIND = 'prompt';

export function isJobApproved(db: DatabaseSync, job: Job): boolean {
  if (job.kind !== PROMPT_JOB_KIND) return true;
  if (job.directiveId === undefined) return false;
  return getDirective(db, job.directiveId)?.active === true;
}
