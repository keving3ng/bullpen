export const KEVIN_QUESTION_KINDS = ['money_or_player_data', 'access_or_login', 'destructive_or_first_publish', 'hands_on'] as const;
export type KevinQuestionKind = (typeof KEVIN_QUESTION_KINDS)[number];

export interface KevinQuestion {
  what: string;
  why: string;
  recommendation: string;
  kind: KevinQuestionKind | 'product_direction';
  options: readonly string[];
  proceeds?: readonly string[];
}

function optionOf(question: KevinQuestion, label: string): { label: string; effect: 'proceed' | 'refuse' } {
  return { label, effect: question.proceeds?.includes(label) === true ? 'proceed' : 'refuse' };
}

export function effectPrefix(effect: unknown): string {
  if (effect === 'proceed') return 'Goes ahead: ';
  return effect === 'refuse' ? 'Holds the ticket: ' : '';
}

export function kevinQuestionBody(taskId: string, question: KevinQuestion, claimToken: string): Record<string, unknown> {
  return {
    task_id: taskId,
    claim_token: claimToken,
    what: question.what,
    why: question.why,
    recommendation: question.recommendation,
    kind: question.kind,
    options: question.options.map((label) => optionOf(question, label)),
  };
}

export interface AgentWait {
  cause: string;
  reason: string;
  action: string;
  checkAfter?: number;
  taskId?: string;
}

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
