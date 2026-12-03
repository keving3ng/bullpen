import type { CoordinatorRun } from '../panels/coordinators.js';
import type { OfficeAgent } from './state.js';

const RUNNING_STATUS = 'running';

/**
 * A clicked figure as the run C3's coordinator detail shows. Built from what the events carried: the run id from
 * the dispatch, the project and ticket. The directive and reason are not in the events the office reads.
 */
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
