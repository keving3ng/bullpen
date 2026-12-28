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

export class ContainerHeldError extends Error {
  constructor(readonly decision: Decision) {
    super('the work of the agent container cannot be delivered');
    this.name = 'ContainerHeldError';
  }
}

export function unsavedCommitsDecision(problem: string): Decision {
  return { kind: 'blocked', reason: `The agent's commits could not be saved, so nothing was delivered: ${problem}` };
}

export function unconfirmedDecision(agentRunId: string): Decision {
  return {
    kind: 'blocked',
    cause: 'user_input',
    reason: `Bullpen could not confirm that the agent container of this work ended (agent run ${agentRunId}), so it did not retry.`,
    userAction: `On Jonas, run: docker rm --force bullpen-agent-${agentRunId}\nThen move this ticket back to Ready. If Bullpen still refuses it because containers were turned off, add ${agentRunId} to BULLPEN_AGENT_ENDED_RUNS and restart Bullpen.`,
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

export function isBackingOff(db: DatabaseSync, now: Date, target?: string): boolean {
  return now.getTime() < backoffUntilMs(listRecentAgentRunStarts(db, BACKOFF_HISTORY, target));
}

export function containerRefusal(db: DatabaseSync, { ticket, autonomous, usesContainers, now }: ContainerDispatch): ContainerRefusal | undefined {
  if (findUnconfirmedAgentRunOfTicket(db, ticket) !== undefined) return 'container_unconfirmed';
  if (!autonomous || !usesContainers) return undefined;
  return isBackingOff(db, now) ? 'container_backoff' : undefined;
}
