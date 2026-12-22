import type { ProjectConfig } from '../config.js';
import type { Supervisor } from '../coordinator/supervisor.js';
import type { ReadyCandidate } from '../scheduler/auto-dispatch.js';

/**
 * BULLPEN-198: "Start now" on Tess's question about a ticket from outside starts it at once, in code: no Leon turn,
 * so nothing the ticket says can steer anything else. The tap has moved it to Ready with Kevin's approval; it starts
 * only if the heartbeat's own candidate check (readyCandidates, re-reading the ticket) finds it admissible: every
 * usual limit applies, Kevin's approval must still match the ticket's text, and a busy repo waits. The autonomous
 * cap alone does not hold it back: Kevin started it himself. A refusal leaves it queued for the heartbeat.
 */
export interface StartNowDeps {
  projects: readonly ProjectConfig[];
  /** readyCandidates for one Bullpen project, as the heartbeat builds them. */
  candidates: (project: string) => Promise<ReadyCandidate[]>;
  supervisor: Pick<Supervisor, 'dispatch'>;
}

const QUEUED = 'It stays in the queue for the heartbeat.';

/** Kevin's one-line reply. */
export async function startApprovedTicket(deps: StartNowDeps, ticket: { id: string; projectId: string }): Promise<string> {
  const project = deps.projects.find((candidate) => candidate.workbenchProject === ticket.projectId);
  if (project === undefined) return `${ticket.id} was not started: it is not in a managed project. ${QUEUED}`;
  const candidate = (await deps.candidates(project.name)).find((entry) => entry.ticket.toUpperCase() === ticket.id.toUpperCase());
  if (candidate === undefined) return `${ticket.id} was not started now: ${project.name} is busy or cannot start work right now. ${QUEUED}`;
  if (candidate.verdict === 'refused') return `${ticket.id} was not started now: ${candidate.reason ?? 'refused'}. ${QUEUED}`;
  const approved = candidate.start?.status === 'approved' ? { approvedFingerprint: candidate.start.fingerprint, ...(candidate.start.selfWindow === true ? { selfStartWindow: true as const } : {}) } : {};
  const result = await deps.supervisor.dispatch({ project: project.name, ticket: candidate.ticket, directiveId: candidate.directiveId, priority: candidate.priority, autonomous: false, ...approved });
  if (!result.ok) return `${ticket.id} was not started now: ${result.reason}. ${QUEUED}`;
  return `${ticket.id} started (run ${result.runId ?? 'unknown'}).`;
}
