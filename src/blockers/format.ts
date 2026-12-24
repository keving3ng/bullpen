/**
 * The one place that shapes a blocker Bullpen writes, and the one shape of a question to Kevin. Workbench accepts an
 * agent-owned block only with a check time or a task it waits on, so every agent wait names one of them.
 */

/** The four kinds of thing that reach Kevin (Workbench QUESTION_KINDS). Anything else is never a question. */
export const KEVIN_QUESTION_KINDS = ['money_or_player_data', 'access_or_login', 'destructive_or_first_publish', 'hands_on'] as const;
export type KevinQuestionKind = (typeof KEVIN_QUESTION_KINDS)[number];

export interface KevinQuestion {
  what: string;
  why: string;
  recommendation: string;
  kind: KevinQuestionKind;
  /** Two to four options Kevin can pick from. */
  options: readonly string[];
}

/** The body of Workbench's POST /api/boardroom/questions, filed under a claim on the ticket. */
export function kevinQuestionBody(taskId: string, question: KevinQuestion, claimToken: string): Record<string, unknown> {
  return {
    task_id: taskId,
    claim_token: claimToken,
    what: question.what,
    why: question.why,
    recommendation: question.recommendation,
    kind: question.kind,
    options: question.options.map((label) => ({ label })),
  };
}

export interface AgentWait {
  cause: string;
  reason: string;
  /** What ends the wait, as the agent describes it to Workbench. */
  action: string;
  /** Epoch seconds: the wait is reassessed then. Required unless `taskId` is given. */
  checkAfter?: number;
  /** The ticket this one waits on (its dependency). */
  taskId?: string;
}

/** The blocker Bullpen writes for an agent-owned wait. Throws when the wait names neither a time nor a task. */
export function agentWaitBlocker(wait: AgentWait): Record<string, unknown> {
  if (wait.checkAfter === undefined && wait.taskId === undefined) {
    throw new Error('an agent-owned wait needs a check time or a task to wait on');
  }
  const resolution: Record<string, unknown> = { owner: 'agent', action: wait.action };
  if (wait.taskId !== undefined) resolution['task_id'] = wait.taskId;
  return {
    cause: wait.cause,
    reason: wait.reason,
    ...(wait.checkAfter === undefined ? {} : { check_after: wait.checkAfter }),
    resolution,
  };
}
