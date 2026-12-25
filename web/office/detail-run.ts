import type { CoordinatorRun } from '../panels/coordinators.js';
import type { OfficeAgent } from './state.js';

const RUNNING_STATUS = 'running';

export function toCoordinatorRun(agent: OfficeAgent): CoordinatorRun {
  return {
    runId: agent.runId,
    project: agent.project,
    ticket: agent.ticket,
    directive: '',
    status: agent.active ? RUNNING_STATUS : agent.outcome,
    startedAt: agent.startedAt,
    endedAt: agent.endedAt,
    outcome: agent.outcome,
    reason: '',
    active: agent.active,
  };
}
