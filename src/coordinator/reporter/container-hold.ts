import type { DatabaseSync } from 'node:sqlite';
import { findUnconfirmedAgentRunOfTicket, listRecentAgentRunStarts } from '../../store/agent-runs.js';
import type { AgentRunStart } from '../../store/agent-runs.js';
import type { Decision } from '../finalize.js';
import { LOST_IN_RESTART } from './intake.js';

const FIRST_BACKOFF_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;
const BACKOFF_HISTORY = 16;

export type ContainerRefusal = 'container_unconfirmed' | 'container_backoff';

export interface ContainerDispatch {
  ticket: string;
  autonomous: boolean;
  usesContainers: boolean;
  now: Date;
}

export class ContainerUnconfirmedError extends Error {
  constructor(readonly decision: Decision) {
    super('the agent container was not confirmed ended');
    this.name = 'ContainerUnconfirmedError';
  }
}

export function unconfirmedDecision(agentRunId: string): Decision {
  return {
    kind: 'blocked',
    cause: 'user_input',
    reason: `Bullpen could not confirm that the agent container of this work ended (agent run ${agentRunId}), so it ran no checks and did not retry.`,
    userAction: `On Jonas, run: docker rm --force bullpen-agent-${agentRunId}\nThen move this ticket back to Ready.`,
  };
}

function neverStarted(runs: readonly AgentRunStart[]): AgentRunStart[] {
  const finished = runs.filter((run) => (run.started || run.lostReason !== undefined) && run.lostReason !== LOST_IN_RESTART);
  const firstStarted = finished.findIndex((run) => run.started);
  return firstStarted === -1 ? finished : finished.slice(0, firstStarted);
}

function backoffUntilMs(runs: readonly AgentRunStart[]): number {
  const failed = neverStarted(runs);
  const [latest] = failed;
  if (latest === undefined) return 0;
  return Date.parse(latest.queuedAt) + Math.min(FIRST_BACKOFF_MS * 2 ** (failed.length - 1), MAX_BACKOFF_MS);
}

export function containerRefusal(db: DatabaseSync, { ticket, autonomous, usesContainers, now }: ContainerDispatch): ContainerRefusal | undefined {
  if (findUnconfirmedAgentRunOfTicket(db, ticket) !== undefined) return 'container_unconfirmed';
  if (!autonomous || !usesContainers) return undefined;
  return now.getTime() < backoffUntilMs(listRecentAgentRunStarts(db, BACKOFF_HISTORY)) ? 'container_backoff' : undefined;
}
