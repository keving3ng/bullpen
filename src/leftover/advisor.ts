import type { ModelRole } from '../model-roles.js';
import type { Job } from './tick.js';

export const HOUR_PASSED = 'the job ran for an hour';
const PLAN_LIMIT = 4000;

export interface Turn {
  role: ModelRole;
  prompt: string;
  output: string;
}

export interface Turns {
  run(turn: Turn): Promise<string | undefined>;
  takePlan(): Promise<string>;
  overdue(): boolean;
  stop(): Promise<string | undefined>;
}

function advicePrompt(job: Job): string {
  return ['You are the advisor. Another model will do the ticket below. Change nothing. Read what you need and answer with a short plan: the approach, the files and the risks to check.', '', job.prompt].join('\n');
}

function plannedPrompt(job: Job, plan: string): string {
  return [job.prompt, '', '## Advisor plan', 'Advice from a second model. The ticket and AGENTS.md win where they differ.', '', plan.slice(0, PLAN_LIMIT)].join('\n');
}

export async function advisedRun(job: Job, turns: Turns): Promise<string | undefined> {
  const why = await turns.run({ role: 'chatgpt_advisor', prompt: advicePrompt(job), output: 'plan.md' })
    ?? (turns.overdue() ? HOUR_PASSED : await turns.stop());
  if (why !== undefined) return why;
  const plan = await turns.takePlan();
  return turns.run({ role: 'chatgpt_implementer', prompt: plannedPrompt(job, plan), output: 'final.md' });
}
