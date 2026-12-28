import type { ProjectConfig } from '../config.js';
import type { Supervisor } from '../coordinator/supervisor.js';
import { readyCandidates } from '../scheduler/auto-dispatch.js';
import type { ReadyCandidate, ReadyCandidateDeps } from '../scheduler/auto-dispatch.js';

export interface StartNowDeps {
  projects: readonly ProjectConfig[];
  candidates: (project: string) => Promise<ReadyCandidate[]>;
  supervisor: Pick<Supervisor, 'dispatch'>;
}

export function startNowCandidates(ready: ReadyCandidateDeps & Required<Pick<ReadyCandidateDeps, 'runLimits'>>): StartNowDeps['candidates'] {
  return (project) => readyCandidates(ready, [project]);
}

const QUEUED = 'It stays in the queue for the heartbeat.';

export async function startApprovedTicket(deps: StartNowDeps, ticket: { id: string; projectId: string }): Promise<string> {
  const project = deps.projects.find((candidate) => candidate.workbenchProject === ticket.projectId);
  if (project === undefined) return `${ticket.id} was not started: it is not in a managed project. ${QUEUED}`;
  const candidate = (await deps.candidates(project.name)).find((entry) => entry.ticket.toUpperCase() === ticket.id.toUpperCase());
  if (candidate === undefined) return `${ticket.id} was not started now: ${project.name} is busy or cannot start work right now. ${QUEUED}`;
  if (candidate.verdict === 'refused') return `${ticket.id} was not started now: ${candidate.reason ?? 'refused'}. ${QUEUED}`;
  const approved = candidate.start?.status === 'approved' ? { approvedFingerprint: candidate.start.fingerprint, ...(candidate.start.selfStart === true ? { selfStart: true as const } : {}) } : {};
  const result = await deps.supervisor.dispatch({ project: project.name, ticket: candidate.ticket, directiveId: candidate.directiveId, priority: candidate.priority, autonomous: false, ...approved });
  if (!result.ok) return `${ticket.id} was not started now: ${result.reason}. ${QUEUED}`;
  return `${ticket.id} started (run ${result.runId ?? 'unknown'}).`;
}
