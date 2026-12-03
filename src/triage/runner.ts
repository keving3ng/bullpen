import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchTaskDetail } from '../clients/workbench.js';
import type { JobRunner } from '../scheduler/scheduler.js';
import { appendEvent } from '../store/events.js';
import { TRIAGE_JOB_NAME } from '../store/jobs.js';
import type { Redactor } from '../store/redact.js';
import type { Pacer } from '../usage/pacer.js';
import type { DecideTicket } from './agent.js';
import { applyDecision } from './apply.js';
import type { TriageWorkbench } from './apply.js';
import { validateDecision } from './decision.js';
import { recordSkipped, recordTriaged, TRIAGE_ACTOR } from './events.js';
import { enforceProvenance } from './provenance.js';
import { buildTriagePrompt } from './prompt.js';
import type { RepoDoc, RepoDocsReader } from './repo-docs.js';
import { gatherOpenTickets, pickBatch, TRIAGE_BATCH_SIZE } from './select.js';
import type { ProjectListingFailure, ProjectTickets, TriageCandidate, TriageListing } from './select.js';

/**
 * Tess's run (the `backlog-triage` job): the oldest unclaimed backlog tickets across every Workbench
 * project, one model query each, decisions validated and applied by code. A ticket that fails in any way
 * stays in backlog for a later run; one ticket's failure never stops the others. Only
 * MAX_CONSECUTIVE_QUERY_FAILURES failed model queries in a row end the run (the service is then most
 * likely down or rate limited); a single failed query is skipped like any other bad ticket.
 */

/** Pacer priority: P3, the lowest; triage is never worth spending reserve on. */
const TRIAGE_PRIORITY = 3;
/** Failed model queries in a row that end a run. */
export const MAX_CONSECUTIVE_QUERY_FAILURES = 3;

export interface TriageRunDeps {
  db: DatabaseSync;
  redactor: Redactor;
  /** Workbench client acting as agent `bullpen-triage`. */
  workbench: TriageListing & TriageWorkbench;
  decide: DecideTicket;
  repoDocs: RepoDocsReader;
  batchSize?: number;
}

export interface TriageRunSummary {
  triaged: number;
  skipped: number;
  /** True when MAX_CONSECUTIVE_QUERY_FAILURES failed model queries in a row ended the run early. */
  stopped: boolean;
}

type TicketResult = 'triaged' | 'skipped' | 'query_failed';

/** What one run knows about each project; open ids shrink as tickets are cancelled as duplicates. */
interface RunState {
  openTickets: Map<string, WorkbenchTaskDetail[]>;
  openIds: Map<string, Set<string>>;
  docs: Map<string, RepoDoc[]>;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function logError(deps: TriageRunDeps, stage: string, error: unknown, extra: Record<string, unknown> = {}): void {
  appendEvent(deps.db, deps.redactor, { actor: TRIAGE_ACTOR, kind: 'error', payload: { stage, message: messageOf(error), ...extra } });
}

function logListingFailures(deps: TriageRunDeps, failures: ProjectListingFailure[]): void {
  for (const failure of failures) logError(deps, 'triage_list', failure.error, { project: failure.projectId });
}

function initialState(projects: ProjectTickets[]): RunState {
  const state: RunState = { openTickets: new Map(), openIds: new Map(), docs: new Map() };
  for (const project of projects) {
    state.openTickets.set(project.projectId, project.open);
    state.openIds.set(project.projectId, new Set(project.open.map((ticket) => ticket.id.toUpperCase())));
  }
  return state;
}

/** Repo docs once per project per run; a failed read means no docs. */
async function docsFor(deps: TriageRunDeps, state: RunState, projectId: string): Promise<RepoDoc[]> {
  const cached = state.docs.get(projectId);
  if (cached !== undefined) return cached;
  let docs: RepoDoc[] = [];
  try {
    docs = await deps.repoDocs(projectId);
  } catch (error) {
    logError(deps, 'triage_repo_docs', error, { project: projectId });
  }
  state.docs.set(projectId, docs);
  return docs;
}

async function promptFor(deps: TriageRunDeps, state: RunState, candidate: TriageCandidate): Promise<string> {
  const docs = await docsFor(deps, state, candidate.projectId);
  return buildTriagePrompt({ ticket: candidate.ticket, openTickets: state.openTickets.get(candidate.projectId) ?? [], docs });
}

function ref(candidate: TriageCandidate): { projectId: string; ticketId: string } {
  return { projectId: candidate.projectId, ticketId: candidate.ticket.id };
}

/** A query that failed, or ended without a decision, skips the ticket. */
function noDecision(deps: TriageRunDeps, candidate: TriageCandidate, failure: string | undefined): TicketResult {
  if (failure === undefined) {
    recordSkipped(deps.db, deps.redactor, ref(candidate), 'no_decision');
    return 'skipped';
  }
  logError(deps, 'triage_query', failure, { ticket: candidate.ticket.id });
  recordSkipped(deps.db, deps.redactor, ref(candidate), 'query_failed');
  return 'query_failed';
}

async function triageOne(deps: TriageRunDeps, state: RunState, candidate: TriageCandidate): Promise<TicketResult> {
  const result = await deps.decide(await promptFor(deps, state, candidate));
  if (result.submitted === undefined) return noDecision(deps, candidate, result.failure);
  const openTicketIds = state.openIds.get(candidate.projectId) ?? new Set<string>();
  const validation = validateDecision(result.submitted, { ticket: candidate.ticket, openTicketIds });
  if (!validation.ok) {
    recordSkipped(deps.db, deps.redactor, ref(candidate), 'invalid_decision', validation.reason);
    return 'skipped';
  }
  // Code, not the model, decides whether a ticket from outside may become Ready (provenance.ts).
  const decision = enforceProvenance(candidate.ticket, validation.decision);
  const outcome = await applyDecision(deps.workbench, candidate.ticket, decision, (text) => deps.redactor.redact(text));
  if (outcome.kind === 'conflict') {
    recordSkipped(deps.db, deps.redactor, ref(candidate), 'version_conflict');
    return 'skipped';
  }
  if (outcome.kind === 'failed') {
    recordSkipped(deps.db, deps.redactor, ref(candidate), 'workbench_error', `${outcome.status}${outcome.code === undefined ? '' : ` ${outcome.code}`}`);
    return 'skipped';
  }
  if (decision.action === 'duplicate') openTicketIds.delete(candidate.ticket.id.toUpperCase());
  if (!outcome.commented) logError(deps, 'triage_comment', 'the triage comment could not be posted', { ticket: candidate.ticket.id });
  recordTriaged(deps.db, deps.redactor, ref(candidate), decision, outcome.fields, outcome.commented);
  return 'triaged';
}

async function triageGuarded(deps: TriageRunDeps, state: RunState, candidate: TriageCandidate): Promise<TicketResult> {
  try {
    return await triageOne(deps, state, candidate);
  } catch (error) {
    logError(deps, 'triage_ticket', error, { ticket: candidate.ticket.id });
    return 'skipped';
  }
}

/** One triage pass. Throws only when Workbench's project list cannot be read. */
export async function runTriage(deps: TriageRunDeps): Promise<TriageRunSummary> {
  const gathered = await gatherOpenTickets(deps.workbench);
  logListingFailures(deps, gathered.failures);
  const state = initialState(gathered.projects);
  const summary: TriageRunSummary = { triaged: 0, skipped: 0, stopped: false };
  let failuresInRow = 0;
  for (const candidate of pickBatch(gathered.projects, deps.batchSize ?? TRIAGE_BATCH_SIZE)) {
    const result = await triageGuarded(deps, state, candidate);
    if (result === 'triaged') summary.triaged += 1;
    if (result !== 'triaged') summary.skipped += 1;
    failuresInRow = result === 'query_failed' ? failuresInRow + 1 : 0;
    if (failuresInRow >= MAX_CONSECUTIVE_QUERY_FAILURES) return { ...summary, stopped: true };
  }
  return summary;
}

export interface TriageRunnerDeps {
  db: DatabaseSync;
  redactor: Redactor;
  pacer: Pick<Pacer, 'admit'>;
  /** Coordinators running now, for the pacer's concurrency check. */
  activeRuns: () => number;
  /** One pass (runTriage with its deps bound). */
  triage: () => Promise<TriageRunSummary>;
}

/** Runner for the `triage` kind. The pacer gates every run at P3; a denial is logged and the next fire retries. */
export function createTriageRunner(deps: TriageRunnerDeps): JobRunner {
  return async (_job, fireAt) => {
    const decision = await deps.pacer.admit({ priority: TRIAGE_PRIORITY, activeRuns: deps.activeRuns() });
    if (!decision.allow) {
      appendEvent(deps.db, deps.redactor, {
        actor: TRIAGE_ACTOR,
        kind: 'job_skipped',
        payload: { job: TRIAGE_JOB_NAME, fireAt: fireAt.toISOString(), reason: 'pacer_denied' },
      });
      return 'skipped';
    }
    await deps.triage();
    return 'ok';
  };
}
