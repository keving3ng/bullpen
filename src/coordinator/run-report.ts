import type { AgentRunReport } from '../clients/workbench.js';

/** BULLPEN-222: the counts a run gathers from its stream lines, and the times it ran between. */
export interface RunTally {
  runId: string;
  ticketId: string;
  /** Turns the run's claude processes reported (each attempt's result line), summed. */
  turns: number;
  toolCalls: number;
  succeeded: boolean;
  startedAtMs: number;
  endedAtMs: number;
}

const MILLISECONDS_PER_SECOND = 1000;

/** The run as Workbench's POST /api/agent-runs takes it. The run id is the key, so a retried report is refused, not counted twice. */
export function agentRunReport(tally: RunTally): AgentRunReport {
  return {
    runKey: tally.runId,
    taskId: tally.ticketId,
    turns: Math.trunc(tally.turns),
    toolCalls: Math.trunc(tally.toolCalls),
    outcome: tally.succeeded ? 'succeeded' : 'failed',
    durationSeconds: Math.max(0, tally.endedAtMs - tally.startedAtMs) / MILLISECONDS_PER_SECOND,
    startedAt: tally.startedAtMs / MILLISECONDS_PER_SECOND,
  };
}
