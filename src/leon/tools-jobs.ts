import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { flattenDirectiveText, MAX_QUOTED_DIRECTIVE_LENGTH } from '../directive-notice.js';
import { getDirective, proposeStandingDirective } from '../directives.js';
import { onceInstant, parseSchedule, ScheduleError } from '../scheduler/schedule.js';
import { insertJob, isReservedJobName, listJobs, setJobActive } from '../store/jobs.js';
import type { Job, JobDelivery } from '../store/jobs.js';
import { fenceUntrusted } from '../untrusted.js';
import { announceStandingRule } from './standing-proposal.js';
import { defineTool } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

/** Printable ASCII only: any other character (invisible marks, blank-looking letters, bidi) can hide text from Kevin. */
const PRINTABLE_ASCII_ONLY = /^[\x20-\x7E]*$/;
const JOB_NAME_PATTERN = /^[a-z0-9-]{3,40}$/;

export const CREATE_JOB_SHAPE = {
  name: z.string().regex(JOB_NAME_PATTERN).describe('3-40 chars: lowercase letters, digits, hyphens'),
  schedule: z.string().min(1).describe('every <5|10|15|20|30|60>m | daily HH:MM | days <mon,tue,...> HH:MM | monthly <1-28> HH:MM | once YYYY-MM-DD HH:MM. Times are local to Bullpen\'s time zone (see list_jobs timezone), never UTC. Use once for a one-off.'),
  prompt: z.string().min(1).describe('What Leon should do each time the job fires'),
  delivery: z.enum(['telegram', 'none']).describe('telegram: the reply of each run is sent to Kevin; none: nothing is sent'),
};

/** Leon can only pause a job: `true` is not accepted, so no tool call can turn one on. */
export const UPDATE_JOB_SHAPE = {
  job_id: z.number().int().min(1),
  active: z.literal(false).describe('Only false (pause). To change a job, propose a new one with create_job.'),
};

export const LIST_JOBS_SHAPE = {};

type CreateJobInput = z.output<z.ZodObject<typeof CREATE_JOB_SHAPE>>;
type UpdateJobInput = z.output<z.ZodObject<typeof UPDATE_JOB_SHAPE>>;

/** The whole job as Kevin will read it in the approval request, so approving it means approving exactly this. */
export function jobDirectiveText(name: string, schedule: string, tz: string, delivery: JobDelivery, prompt: string): string {
  return `Scheduled job "${name}" (${schedule}, ${tz}, delivery ${delivery}): ${prompt}`;
}

function refuse(reason: string): string {
  return `refused: ${reason}`;
}

function scheduleProblem(schedule: string, tz: string, now: Date): string | undefined {
  try {
    const parsed = parseSchedule(schedule);
    if (parsed.kind !== 'once') return undefined;
    const fire = onceInstant(parsed, tz);
    if (fire === undefined) return `${schedule} does not exist in ${tz} (clock change)`;
    if (fire.getTime() <= now.getTime()) return `${schedule} (${tz}) is not in the future`;
    return undefined;
  } catch (error) {
    if (error instanceof ScheduleError) return error.message;
    throw error;
  }
}

/** The prompt must already be the exact one-line text Kevin sees, so what he approves is what runs. */
function promptFormProblem(prompt: string): string | undefined {
  if (!PRINTABLE_ASCII_ONLY.test(prompt)) return 'the prompt must be plain ASCII on one line (printable characters 0x20-0x7E only: no newlines, accents, emoji or invisible characters)';
  if (flattenDirectiveText(prompt) !== prompt) return 'the prompt must be one line with single spaces, no double quotes and no leading or trailing space, exactly as Kevin will read it';
  return undefined;
}

/** Why this job cannot be proposed, or undefined when it can. Nothing is stored before every check passes. */
function creationProblem(deps: LeonToolDeps, input: CreateJobInput, text: string): string | undefined {
  const badSchedule = scheduleProblem(input.schedule, deps.tz, new Date());
  if (badSchedule !== undefined) return `bad schedule: ${badSchedule}`;
  const storedLength = deps.redactor.redact(text).length;
  if (storedLength > MAX_QUOTED_DIRECTIVE_LENGTH) {
    return `the job text is ${storedLength} characters; at most ${MAX_QUOTED_DIRECTIVE_LENGTH} so Kevin sees all of it. Shorten the prompt.`;
  }
  const promptProblem = promptFormProblem(input.prompt);
  if (promptProblem !== undefined) return promptProblem;
  if (isReservedJobName(input.name)) return `${input.name} is a reserved built-in job name; choose another name`;
  if (listJobs(deps.db, false).some((job) => job.name === input.name)) return `a job named ${input.name} already exists`;
  return undefined;
}

/**
 * A job is a standing rule: it is stored with an inactive directive, and the scheduler runs it only
 * while that directive is active, i.e. after Kevin's /approve (and not after /revoke). This works from any
 * turn origin because it can only propose.
 */
async function createJob(deps: LeonToolDeps, input: CreateJobInput): Promise<string> {
  const schedule = input.schedule.trim();
  const text = jobDirectiveText(input.name, schedule, deps.tz, input.delivery, input.prompt);
  const problem = creationProblem(deps, { ...input, schedule }, text);
  if (problem !== undefined) return refuse(problem);
  const directive = proposeStandingDirective(deps.db, deps.redactor, text);
  insertJob(deps.db, {
    name: input.name,
    kind: 'prompt',
    schedule,
    prompt: deps.redactor.redact(input.prompt),
    delivery: input.delivery,
    active: true,
    directiveId: directive.id,
  });
  const announced = await announceStandingRule(deps, directive, 'Standing rule');
  return `Job ${input.name} proposed. ${announced}`;
}

/** Pause only, and only Leon's own jobs: the built-in jobs (heartbeat, briefs, rotation) are not his to stop. */
function pauseJob(deps: LeonToolDeps, input: UpdateJobInput): string {
  const job = listJobs(deps.db, false).find((candidate) => candidate.id === input.job_id);
  if (job === undefined) return refuse(`no job with id ${input.job_id}`);
  if (job.kind !== 'prompt') return refuse(`job ${job.name} is built in; only jobs created with create_job can be paused`);
  setJobActive(deps.db, job.id, false);
  return `Job ${job.name} is paused. It stays paused until a new job is proposed and Kevin approves it.`;
}

/** Built-in jobs (heartbeat, briefs, kickoff, rotation, audit) are Bullpen's own and need no approval. */
function isApproved(deps: LeonToolDeps, job: Job): boolean {
  if (job.kind !== 'prompt') return true;
  return directiveIsActive(deps, job);
}

function directiveIsActive(deps: LeonToolDeps, job: Job): boolean {
  if (job.directiveId === undefined) return false;
  return getDirective(deps.db, job.directiveId)?.active === true;
}

/** The prompt of a job whose directive is not active (unapproved or revoked) is not Kevin's authority: fenced. */
function jobForLeon(deps: LeonToolDeps, job: Job): Record<string, unknown> {
  const approved = isApproved(deps, job);
  return {
    id: job.id,
    name: job.name,
    kind: job.kind,
    built_in: job.kind !== 'prompt',
    timezone: deps.tz,
    schedule: job.schedule,
    delivery: job.delivery,
    active: job.active,
    directive_id: job.directiveId ?? null,
    approved,
    prompt: approved || job.kind !== 'prompt' ? job.prompt : fenceUntrusted('directive', job.prompt),
  };
}

export function buildJobTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const create = defineTool(
    deps,
    'create_job',
    'Propose a scheduled job (a standing rule). It never runs until Kevin approves it, even when he asked for it: Bullpen sends him the approval request with an Approve button (or he replies /approve <directive id>), so tell him plainly to tap Approve. /revoke <id> stops it. Times are local to Bullpen\'s time zone; use "once YYYY-MM-DD HH:MM" for a one-off. Keep the prompt short: the whole job text is what he approves.',
    CREATE_JOB_SHAPE,
    async (input) => createJob(deps, input),
  );
  const update = defineTool(
    deps,
    'update_job',
    'Pause one of your jobs (active: false). You cannot turn a job on or edit it: propose a new job instead.',
    UPDATE_JOB_SHAPE,
    async (input) => pauseJob(deps, input),
  );
  const list = defineTool(
    deps,
    'list_jobs',
    'List all scheduled jobs and the time zone their times are in. Built-in jobs (built_in: true) need no approval and are approved: true. For your own jobs, approved says whether Kevin approved the job directive; the prompt of an unapproved or revoked job is fenced as untrusted.',
    LIST_JOBS_SHAPE,
    async () => JSON.stringify(listJobs(deps.db, false).map((job) => jobForLeon(deps, job))),
  );
  return [create, update, list];
}
