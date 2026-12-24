import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient, WorkbenchComment, WorkbenchTaskDetail } from '../clients/workbench.js';
import { NO_CUTOVER } from '../creator-auth.js';
import { PROTECTED_WORKBENCH_PROJECTS, SELF_TRUSTED_CREATORS } from '../dispatch-authority.js';
import type { AuthCutover } from '../creator-auth.js';
import type { JobRunner } from '../scheduler/scheduler.js';
import { appendEvent } from '../store/events.js';
import { activeHold } from '../store/holds.js';
import { TRIAGE_JOB_NAME } from '../store/jobs.js';
import type { Redactor } from '../store/redact.js';
import type { Pacer } from '../usage/pacer.js';
import type { DecideTicket } from './agent.js';
import { applyDecision, cleanDecision } from './apply.js';
import { sweepCapabilities } from './capability-ledger.js';
import type { CapabilityConfig } from './capability-ledger.js';
import { hasCancelRequest } from './cancel-request.js';
import type { TriageWorkbench } from './apply.js';
import { withoutRecordedAnswers } from './recorded-answers.js';
import type { TriageDecision } from './decision.js';
import { validateDecision } from './decision.js';
import { isStuck, kevinAnswersFor, recordRun, recordSkipped, recordTriaged, TRIAGE_ACTOR, triagedTicketIds, undecidedFingerprints } from './events.js';
import type { TriagedTicket } from './events.js';
import { buildTriagePrompt, KEVIN_ANSWER_LIMIT, TRIAGE_COMMENT_LIMIT } from './prompt.js';
import { enforceProvenance } from './provenance.js';
import type { RepoDoc, RepoDocsReader } from './repo-docs.js';
import { gatherOpenTickets, oldestBatch, ticketTextFingerprint, TRIAGE_BATCH_SIZE, triageCandidates } from './select.js';
import type { ProjectListingFailure, ProjectTickets, TriageCandidate, TriageListing } from './select.js';
import { errorMessage } from '../errors.js';
import { hasExternalProvenance } from './provenance.js';

/**
 * Tess's run (the `backlog-triage` job): the oldest unclaimed needs_spec tickets across every Workbench project (new Ready tickets
 * are skipped, BULLPEN-232, select.ts), one model query each, decisions validated and applied by code. A ticket that
 * fails in any way stays as it is for a later run; one ticket's failure never stops the others. Only
 * MAX_CONSECUTIVE_QUERY_FAILURES failed model queries in a row end the run (the service is then most
 * likely down or rate limited). A ticket skipped STUCK_SKIP_COUNT times at one version is left alone
 * until it changes (events.ts), and the pacer is asked again every PACER_RECHECK_EVERY tickets.
 */

/** Pacer priority: P3, the lowest; triage is never worth spending reserve on. */
export const TRIAGE_PRIORITY = 3;
/** Failed model queries in a row that end a run. */
export const MAX_CONSECUTIVE_QUERY_FAILURES = 3;
/** The pacer is asked again before every this many tickets after the first batch of them. */
export const PACER_RECHECK_EVERY = 5;

export interface TriageRunDeps {
  db: DatabaseSync;
  redactor: Redactor;
  /** Workbench client acting as agent `bullpen-triage`. */
  workbench: TriageListing & TriageWorkbench & Pick<WorkbenchClient, 'listComments'>;
  decide: DecideTicket;
  repoDocs: RepoDocsReader;
  /** Asked again every PACER_RECHECK_EVERY tickets; false ends the run. Absent: never re-asked. */
  mayContinue?: () => Promise<boolean>;
  batchSize?: number;
  /** Workbench's auth cutover (BENCH-85), read once per run; never throws (src/creator-auth.ts). */
  authCutover: () => Promise<AuthCutover>;
  /** For Kevin's holds (a held ticket is never triaged). Absent: the system clock. */
  now?: () => Date;
  /** Workbench ids of docs projects: their tickets are triaged after every other project's. Absent: none. */
  lowUrgencyProjects?: readonly string[];
  /**
   * Workbench ids of protected projects (src/dispatch-authority.ts), beyond the built-in PROTECTED_WORKBENCH_PROJECTS.
   * Their dispatch trusts the ticket's creator, so triage never writes text (acceptance) into their tickets.
   */
  protectedProjects?: readonly string[];
  /** BULLPEN-72 trial: Workbench ids of projects whose tickets get a "Start here" / "Skip" list. Absent: none. */
  readingListProjects?: readonly string[];
  /** BULLPEN-203: every listed open ticket's capability verdict is recomputed from the same listing. Absent: none. */
  capability?: CapabilityConfig;
}

export interface TriageRunSummary {
  triaged: number;
  skipped: number;
  /** Candidates left alone because they are stuck at their current version. */
  stuck: number;
  /** True when failed queries in a row or a pacer denial ended the run early. */
  stopped: boolean;
}

type TicketResult = 'triaged' | 'skipped' | 'query_failed';

/** What one run knows about each project; tickets cancelled as duplicates are pruned as the run goes. */
interface RunState {
  openTickets: Map<string, Map<string, WorkbenchTaskDetail>>;
  docs: Map<string, RepoDoc[]>;
  cutover: AuthCutover;
}

function logError(deps: TriageRunDeps, stage: string, error: unknown, extra: Record<string, unknown> = {}): void {
  appendEvent(deps.db, deps.redactor, { actor: TRIAGE_ACTOR, kind: 'error', payload: { stage, message: errorMessage(error), ...extra } });
}

function logListingFailures(deps: TriageRunDeps, failures: ProjectListingFailure[]): void {
  for (const failure of failures) logError(deps, 'triage_list', failure.error, { project: failure.projectId });
}

function initialState(projects: ProjectTickets[], cutover: AuthCutover): RunState {
  const state: RunState = { openTickets: new Map(), docs: new Map(), cutover };
  for (const project of projects) {
    state.openTickets.set(project.projectId, new Map(project.open.map((ticket) => [ticket.id.toUpperCase(), ticket])));
  }
  return state;
}

function openTicketsOf(state: RunState, projectId: string): Map<string, WorkbenchTaskDetail> {
  return state.openTickets.get(projectId) ?? new Map<string, WorkbenchTaskDetail>();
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

/** The ticket's latest comments; a failed read means none (the ticket is still triaged). */
/** BULLPEN-231: undefined when the comments cannot be read, so no decision is made without checking them for a cancel request. */
async function commentsFor(deps: TriageRunDeps, ticketId: string): Promise<WorkbenchComment[] | undefined> {
  try {
    return await deps.workbench.listComments(ticketId, TRIAGE_COMMENT_LIMIT);
  } catch (error) {
    logError(deps, 'triage_comments', error, { ticket: ticketId });
    return undefined;
  }
}

function inReadingListTrial(deps: TriageRunDeps, candidate: TriageCandidate): boolean {
  return (deps.readingListProjects ?? []).includes(candidate.projectId);
}

async function promptFor(deps: TriageRunDeps, state: RunState, candidate: TriageCandidate, comments: WorkbenchComment[]): Promise<string> {
  const docs = await docsFor(deps, state, candidate.projectId);
  const openTickets = [...openTicketsOf(state, candidate.projectId).values()];
  const kevinAnswers = kevinAnswersFor(deps.db, candidate.ticket.id, candidate.ticket.version, KEVIN_ANSWER_LIMIT);
  const readingList = inReadingListTrial(deps, candidate);
  return buildTriagePrompt({ ticket: candidate.ticket, openTickets, comments, kevinAnswers, docs, cutover: state.cutover, readingList });
}

function ref(candidate: TriageCandidate): TriagedTicket {
  return { projectId: candidate.projectId, ticketId: candidate.ticket.id, version: candidate.ticket.version };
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

function isProtectedCandidate(deps: TriageRunDeps, candidate: TriageCandidate): boolean {
  return PROTECTED_WORKBENCH_PROJECTS.includes(candidate.projectId) || (deps.protectedProjects ?? []).includes(candidate.projectId);
}

/**
 * A protected project's ticket (Bullpen, Workbench, kegclaude) is dispatched on its creator's trust, so text the
 * model wrote must not reach its coordinator: the acceptance criteria and dependencies triage would add are
 * dropped. Status, work type and complexity still apply (BULLPEN-244): they are bounded values (a fixed list, an
 * integer 1-10), never text, and nothing on the trusted path reads them. The coordinator prompt carries neither,
 * a protected project always runs on Opus, decided before complexity is read (coordinator/model.ts), so on one it
 * only reaches the model_choice event and the triage wait (events.ts needsNoTriageWait): a score there means triage already ran, and a protected
 * ticket still waits for Kevin's approval to start. If either ever steers a protected project's dispatch, model or
 * prompt, drop it here first (docs/OPERATIONS.md).
 */
function withoutTriageText(decision: TriageDecision): TriageDecision {
  if (decision.action === 'duplicate') return decision;
  const { readingList: _dropped, ...fields } = decision.fields;
  const cleaned: TriageDecision = { ...decision, fields: { ...fields, acceptance: undefined, addDependsOn: [] } };
  if (cleaned.action !== 'ready') return cleaned;
  if (cleaned.agentDecision === undefined) return { action: 'ready', fields: cleaned.fields };
  // Tess's decision on an open point is triage text, which a protected ticket never gets. The open point waits
  // undecided instead of its decision being dropped, and is looked at again only once the ticket's text changes.
  return { action: 'blocked', fields: cleaned.fields, question: cleaned.agentDecision.question, options: [cleaned.agentDecision.option], provenance: false, toKevin: false, heldBack: cleaned.agentDecision };
}

/** A version conflict or outage here is logged and the run goes on; the next run holds the ticket. */
async function holdUndecided(deps: TriageRunDeps, candidate: TriageCandidate): Promise<void> {
  try {
    await deps.workbench.updateTicket(candidate.ticket.id, candidate.ticket.version, { status: 'needs_spec' });
  } catch (error) {
    appendEvent(deps.db, deps.redactor, { actor: 'triage', kind: 'error', payload: { stage: 'triage_hold', ticket: candidate.ticket.id, message: error instanceof Error ? error.message : String(error) } });
  }
}

async function triageOne(deps: TriageRunDeps, state: RunState, candidate: TriageCandidate): Promise<TicketResult> {
  const comments = await commentsFor(deps, candidate.ticket.id);
  // BULLPEN-231: unread comments may hold a cancel request, so the ticket waits for the next run (no status: not stuck).
  if (comments === undefined) {
    recordSkipped(deps.db, deps.redactor, ref(candidate), 'workbench_error', 'comments unreadable');
    return 'skipped';
  }
  // BULLPEN-231: a cancel, stop or withdraw request in the latest comments leaves the ticket alone, before any decision.
  if (hasCancelRequest(comments, candidate.ticket, SELF_TRUSTED_CREATORS)) {
    recordSkipped(deps.db, deps.redactor, ref(candidate), 'cancel_requested');
    return 'skipped';
  }
  const result = await deps.decide(await promptFor(deps, state, candidate, comments));
  if (result.submitted === undefined) return noDecision(deps, candidate, result.failure);
  const openTickets = openTicketsOf(state, candidate.projectId);
  const context = { ticket: candidate.ticket, openTickets, cutover: state.cutover, readingList: inReadingListTrial(deps, candidate) };
  const validation = validateDecision(result.submitted, context);
  if (!validation.ok) {
    recordSkipped(deps.db, deps.redactor, ref(candidate), 'invalid_decision', validation.reason);
    // Fail closed: a ready ticket Tess could not validly decide is held in needs-spec, never left dispatchable undecided.
    if (candidate.ticket.status === 'ready') await holdUndecided(deps, candidate);
    return 'skipped';
  }
  const redact = (text: string): string => deps.redactor.redact(text);
  // Code, not the model, decides whether a ticket from outside may become Ready (provenance.ts).
  const provenanced = enforceProvenance(candidate.ticket, validation.decision, state.cutover);
  const decision = cleanDecision(isProtectedCandidate(deps, candidate) ? withoutTriageText(provenanced) : provenanced, redact);
  const outcome = await applyDecision(deps.workbench, candidate.ticket, decision, redact);
  if (outcome.kind === 'conflict') {
    recordSkipped(deps.db, deps.redactor, ref(candidate), 'version_conflict');
    return 'skipped';
  }
  if (outcome.kind === 'failed') {
    const detail = `${outcome.status}${outcome.code === undefined ? '' : ` ${outcome.code}`}`;
    recordSkipped(deps.db, deps.redactor, ref(candidate), 'workbench_error', detail, outcome.status);
    return 'skipped';
  }
  if (decision.action === 'duplicate') openTickets.delete(candidate.ticket.id.toUpperCase());
  if (!outcome.commented) logError(deps, 'triage_comment', 'the triage comment could not be posted', { ticket: candidate.ticket.id });
  recordTriaged(deps.db, deps.redactor, ref(candidate), decision, { fields: outcome.fields, commented: outcome.commented, version: outcome.version, textFingerprint: ticketTextFingerprint(candidate.ticket) });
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

async function pacerStops(deps: TriageRunDeps, index: number): Promise<boolean> {
  if (index === 0 || index % PACER_RECHECK_EVERY !== 0 || deps.mayContinue === undefined) return false;
  return !(await deps.mayContinue());
}

async function triageBatch(deps: TriageRunDeps, state: RunState, batch: TriageCandidate[], summary: TriageRunSummary): Promise<TriageRunSummary> {
  let failuresInRow = 0;
  for (const [index, candidate] of batch.entries()) {
    if (await pacerStops(deps, index)) return { ...summary, stopped: true };
    const result = await triageGuarded(deps, state, candidate);
    if (result === 'triaged') summary.triaged += 1;
    if (result !== 'triaged') summary.skipped += 1;
    failuresInRow = result === 'query_failed' ? failuresInRow + 1 : 0;
    if (failuresInRow >= MAX_CONSECUTIVE_QUERY_FAILURES) return { ...summary, stopped: true };
  }
  return summary;
}

/** BULLPEN-203: the capability sweep never stops triage; a failure is logged and the verdicts turn stale. */
function sweepGuarded(deps: Pick<TriageRunDeps, 'db' | 'redactor' | 'capability'>, listed: ProjectTickets[], now: Date): void {
  if (deps.capability === undefined) return;
  try {
    sweepCapabilities(deps.db, deps.redactor, listed, deps.capability, now);
  } catch (error) {
    appendEvent(deps.db, deps.redactor, { actor: TRIAGE_ACTOR, kind: 'error', payload: { stage: 'capability_sweep', message: errorMessage(error) } });
  }
}

/**
 * BULLPEN-203: the capability sweep alone (no model query), for a triage fire the pacer denied, so verdicts stay
 * fresh while triage itself waits. Throws only when Workbench's project list cannot be read.
 */
export async function sweepOnly(deps: Pick<TriageRunDeps, 'db' | 'redactor' | 'workbench' | 'capability' | 'now'>): Promise<void> {
  const gathered = await gatherOpenTickets(deps.workbench);
  sweepGuarded(deps, gathered.projects, deps.now?.() ?? new Date());
}

/** One triage pass, summarised in a `triage_run` event. Throws only when Workbench's project list cannot be read. */
export async function runTriage(deps: TriageRunDeps): Promise<TriageRunSummary> {
  const gathered = await gatherOpenTickets(deps.workbench);
  logListingFailures(deps, gathered.failures);
  const now = deps.now?.() ?? new Date();
  sweepGuarded(deps, gathered.projects, now);
  // Kevin's holds: Tess leaves a held ticket alone (it is neither triaged nor counted as stuck).
  const candidates = triageCandidates(gathered.projects, triagedTicketIds(deps.db), undefined, undecidedFingerprints(deps.db)).filter((candidate) => activeHold(deps.db, candidate.ticket.id, now) === undefined);
  const notStuck = candidates.filter((candidate) => !isStuck(deps.db, candidate.ticket.id, candidate.ticket.version));
  const cutover = notStuck.length === 0 ? NO_CUTOVER : await deps.authCutover();
  // A ready ticket whose answer from Kevin is already in its Workbench comments is not asked again (recorded-answers.ts).
  const workable = await withoutRecordedAnswers(deps, notStuck, triagedTicketIds(deps.db), (candidate) => hasExternalProvenance(candidate.ticket, cutover));
  const batch = oldestBatch(workable, deps.batchSize ?? TRIAGE_BATCH_SIZE, new Set(deps.lowUrgencyProjects ?? []));
  const start: TriageRunSummary = { triaged: 0, skipped: 0, stuck: candidates.length - notStuck.length, stopped: false };
  const summary = await triageBatch(deps, initialState(gathered.projects, cutover), batch, start);
  recordRun(deps.db, deps.redactor, summary);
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
  /** BULLPEN-203: the capability sweep alone, run when the pacer denies triage (sweepOnly). Absent: none. */
  sweepOnly?: () => Promise<void>;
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
      try {
        await deps.sweepOnly?.();
      } catch (error) {
        appendEvent(deps.db, deps.redactor, { actor: TRIAGE_ACTOR, kind: 'error', payload: { stage: 'capability_sweep', message: errorMessage(error) } });
      }
      return 'skipped';
    }
    await deps.triage();
    return 'ok';
  };
}
