import type { DatabaseSync } from 'node:sqlite';
import { getDirective } from './directives.js';
import type { Job } from './store/jobs.js';

const PROMPT_JOB_KIND = 'prompt';

/**
 * Built-in jobs (heartbeat, briefs, kickoff, rotation, audit) are Bullpen's own and need no approval. A prompt
 * job is approved only while its directive is active; an unapproved or revoked job's prompt is not Kevin's.
 */
export function isJobApproved(db: DatabaseSync, job: Job): boolean {
  if (job.kind !== PROMPT_JOB_KIND) return true;
  if (job.directiveId === undefined) return false;
  return getDirective(db, job.directiveId)?.active === true;
}
