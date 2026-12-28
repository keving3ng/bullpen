import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient, WorkbenchComment, WorkbenchTaskDetail } from '../clients/workbench.js';
import { isForegroundHandoff } from '../reroute/label.js';
import { creatorNameBelievable, NO_CUTOVER } from '../creator-auth.js';
import { hasNoBullpenLabel, PROTECTED_WORKBENCH_PROJECTS, SELF_TRUSTED_CREATORS } from '../dispatch-authority.js';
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
import type { ApplyOutcome, TriageWorkbench } from './apply.js';
import { withoutRecordedAnswers } from './recorded-answers.js';
import type { TriageDecision } from './decision.js';
import { validateDecision } from './decision.js';
import type { KevinAnswer } from './events.js';
import { handledTicketIds, isStuck, kevinAnswersFor, recordRun, recordSkipped, recordTriaged, TRIAGE_ACTOR, triagedTicketIds, undecidedFingerprints } from './events.js';
import type { TriagedTicket } from './events.js';
import { buildTriagePrompt, KEVIN_ANSWER_LIMIT, TRIAGE_COMMENT_LIMIT } from './prompt.js';
import { enforceProvenance } from './provenance.js';
import type { RepoDoc, RepoDocsReader } from './repo-docs.js';
import { gatherOpenTickets, oldestBatch, ticketTextFingerprint, TRIAGE_BATCH_SIZE, triageCandidates } from './select.js';
import type { ProjectListingFailure, ProjectTickets, TriageCandidate, TriageListing } from './select.js';
import { errorMessage } from '../errors.js';
import { isHalfReopened } from '../leon/ticket-close.js';
import { hasExternalProvenance } from './provenance.js';
import type { QuestionCheck } from '../question-check.js';
import { closingStatus, isHoldOption } from '../leon/ticket-decisions.js';
import type { WorkbenchQuestionClient } from '../clients/workbench.js';

const NOT_BUILDING = /\b(?:no|not|never|none|nothing|don'?t|won'?t|close|cancel|drop|delete|remove|discard|abandon|skip|wait|hold|defer|later|keep|leave)\b/i;
export const TRIAGE_PRIORITY = 3;
export const MAX_CONSECUTIVE_QUERY_FAILURES = 3;
export const PACER_RECHECK_EVERY = 5;

export interface TriageRunDeps {
  db: DatabaseSync;
  redactor: Redactor;
  workbench: TriageListing & TriageWorkbench & Pick<WorkbenchClient, 'listComments' | 'listDecisions'>;
  decide: DecideTicket;
  questions?: WorkbenchQuestionClient;
  questionCheck: QuestionCheck;
  repoDocs: RepoDocsReader;
  mayContinue?: () => Promise<boolean>;
  batchSize?: number;
  authCutover: () => Promise<AuthCutover>;
  now?: () => Date;
  lowUrgencyProjects?: readonly string[];
  protectedProjects?: readonly string[];
  readingListProjects?: readonly string[];
  capability?: CapabilityConfig;
  reroute?: (listed: readonly ProjectTickets[]) => Promise<void>;
}

export interface TriageRunSummary {
  triaged: number;
  skipped: number;
  stuck: number;
  stopped: boolean;
}

type TicketResult = 'triaged' | 'skipped' | 'query_failed';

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

interface Heard {
  comments: WorkbenchComment[];
  decisions: KevinAnswer[];
}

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

async function decisionsFor(deps: TriageRunDeps, ticketId: string): Promise<KevinAnswer[] | undefined> {
  try {
    const decisions = await deps.workbench.listDecisions?.(ticketId) ?? [];
    return decisions.map((decision) => ({ question: decision.question, option: decision.outcome }));
  } catch (error) {
    logError(deps, 'triage_decisions', error, { ticket: ticketId });
    return undefined;
  }
}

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

async function promptFor(deps: TriageRunDeps, state: RunState, candidate: TriageCandidate, heard: Heard): Promise<string> {
  const { comments, decisions } = heard;
  const docs = await docsFor(deps, state, candidate.projectId);
  const openTickets = [...openTicketsOf(state, candidate.projectId).values()];
  const tapped = kevinAnswersFor(deps.db, candidate.ticket.id, candidate.ticket.version, KEVIN_ANSWER_LIMIT);
  const kevinAnswers = [...decisions.slice(-KEVIN_ANSWER_LIMIT), ...tapped];
  const readingList = inReadingListTrial(deps, candidate);
  return buildTriagePrompt({ ticket: candidate.ticket, openTickets, comments, kevinAnswers, docs, cutover: state.cutover, readingList });
}

function ref(candidate: TriageCandidate): TriagedTicket {
  return { projectId: candidate.projectId, ticketId: candidate.ticket.id, version: candidate.ticket.version };
}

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

function withoutTriageText(decision: TriageDecision): TriageDecision {
  if (decision.action === 'duplicate') return decision;
  const { readingList: _dropped, followUps, ...fields } = decision.fields;
  const quotesTicket = followUps !== undefined && fields.acceptance === undefined;
  const cleaned: TriageDecision = { ...decision, fields: { ...fields, acceptance: undefined, addDependsOn: [], ...(quotesTicket ? { commentFollowUps: followUps } : {}) } };
  if (cleaned.action !== 'ready') return cleaned;
  if (cleaned.agentDecision === undefined) return { action: 'ready', fields: cleaned.fields };
  return { action: 'blocked', fields: cleaned.fields, question: cleaned.agentDecision.question, options: [cleaned.agentDecision.option], provenance: false, toKevin: false, heldBack: cleaned.agentDecision };
}

async function holdUndecided(deps: TriageRunDeps, candidate: TriageCandidate): Promise<void> {
  try {
    await deps.workbench.updateTicket(candidate.ticket.id, candidate.ticket.version, { status: 'needs_spec' });
  } catch (error) {
    appendEvent(deps.db, deps.redactor, { actor: 'triage', kind: 'error', payload: { stage: 'triage_hold', ticket: candidate.ticket.id, message: error instanceof Error ? error.message : String(error) } });
  }
}

async function settledByTess(deps: TriageRunDeps, state: RunState, candidate: TriageCandidate, decision: TriageDecision): Promise<TriageDecision> {
  if (decision.action !== 'blocked' || decision.toKevin !== true || decision.recommended === undefined) return decision;
  if (isProtectedCandidate(deps, candidate) || hasExternalProvenance(candidate.ticket, state.cutover)) return decision;
  const { question, options, recommended } = decision;
  const worded = recommended.option.replaceAll('\u2019', "'");
  if (isHoldOption(worded) || NOT_BUILDING.test(worded) || closingStatus(worded, candidate.ticket.id) !== undefined) return decision;
  const sendBack = await deps.questionCheck({ asker: 'tess', questions: [{ question, options, recommended: recommended.option }], tickets: [candidate.ticket] });
  if (!sendBack) return decision;
  return { action: 'ready', fields: decision.fields, agentDecision: { question, option: recommended.option, reason: recommended.reason } };
}

function recordedDecision(decision: TriageDecision, asked: Extract<ApplyOutcome, { kind: 'applied' }>['asked']): TriageDecision {
  if (decision.action !== 'blocked') return decision;
  if (asked === 'answered') return { action: 'ready', fields: decision.fields };
  return asked === 'parked' ? { ...decision, toKevin: false } : decision;
}

async function triageOne(deps: TriageRunDeps, state: RunState, candidate: TriageCandidate): Promise<TicketResult> {
  const comments = await commentsFor(deps, candidate.ticket.id);
  if (comments === undefined) {
    recordSkipped(deps.db, deps.redactor, ref(candidate), 'workbench_error', 'comments unreadable');
    return 'skipped';
  }
  if (hasCancelRequest(comments, candidate.ticket, SELF_TRUSTED_CREATORS)) {
    recordSkipped(deps.db, deps.redactor, ref(candidate), 'cancel_requested');
    return 'skipped';
  }
  const decisions = await decisionsFor(deps, candidate.ticket.id);
  if (decisions === undefined) {
    recordSkipped(deps.db, deps.redactor, ref(candidate), 'workbench_error', 'decisions unreadable');
    return 'skipped';
  }
  const result = await deps.decide(await promptFor(deps, state, candidate, { comments, decisions }));
  if (result.submitted === undefined) return noDecision(deps, candidate, result.failure);
  const openTickets = openTicketsOf(state, candidate.projectId);
  const context = { ticket: candidate.ticket, openTickets, cutover: state.cutover, readingList: inReadingListTrial(deps, candidate) };
  const validation = validateDecision(result.submitted, context);
  if (!validation.ok) {
    recordSkipped(deps.db, deps.redactor, ref(candidate), 'invalid_decision', validation.reason);
    if (candidate.ticket.status === 'ready') await holdUndecided(deps, candidate);
    return 'skipped';
  }
  const redact = (text: string): string => deps.redactor.redact(text);
  const settled = await settledByTess(deps, state, candidate, validation.decision);
  const provenanced = enforceProvenance(candidate.ticket, settled, state.cutover);
  const decision = cleanDecision(isProtectedCandidate(deps, candidate) ? withoutTriageText(provenanced) : provenanced, redact);
  const outcome = await applyDecision(deps.workbench, candidate.ticket, decision, redact, deps.questions);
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
  if (!outcome.commented && outcome.silent !== true) logError(deps, 'triage_comment', 'the triage comment could not be posted', { ticket: candidate.ticket.id });
  const recorded = recordedDecision(decision, outcome.asked);
  const channel = outcome.asked === 'filed' || outcome.asked === 'parked' ? { channel: 'workbench' as const } : {};
  recordTriaged(deps.db, deps.redactor, ref(candidate), recorded, { fields: outcome.fields, commented: outcome.commented, ...(outcome.held === true ? { held: true } : {}), ...channel, version: outcome.version, textFingerprint: outcome.parkedFingerprint ?? ticketTextFingerprint(candidate.ticket) });
  return 'triaged';
}

function isLeftToOtherAgents(ticket: WorkbenchTaskDetail, cutover: AuthCutover, handled: ReadonlySet<string>): boolean {
  if (handled.has(ticket.id.toUpperCase())) return false;
  return hasNoBullpenLabel(ticket) && !hasExternalProvenance(ticket, cutover);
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

function sweepGuarded(deps: Pick<TriageRunDeps, 'db' | 'redactor' | 'capability'>, listed: ProjectTickets[], now: Date): void {
  if (deps.capability === undefined) return;
  try {
    sweepCapabilities(deps.db, deps.redactor, listed, deps.capability, now);
  } catch (error) {
    appendEvent(deps.db, deps.redactor, { actor: TRIAGE_ACTOR, kind: 'error', payload: { stage: 'capability_sweep', message: errorMessage(error) } });
  }
}

async function rerouteGuarded(deps: Pick<TriageRunDeps, 'db' | 'redactor' | 'reroute'>, listed: ProjectTickets[]): Promise<void> {
  try {
    await deps.reroute?.(listed);
  } catch (error) {
    appendEvent(deps.db, deps.redactor, { actor: TRIAGE_ACTOR, kind: 'error', payload: { stage: 'reroute', message: errorMessage(error) } });
  }
}

export async function sweepOnly(deps: Pick<TriageRunDeps, 'db' | 'redactor' | 'workbench' | 'capability' | 'reroute' | 'now'>): Promise<void> {
  const gathered = await gatherOpenTickets(deps.workbench);
  sweepGuarded(deps, gathered.projects, deps.now?.() ?? new Date());
  await rerouteGuarded(deps, gathered.projects);
}

export async function runTriage(deps: TriageRunDeps): Promise<TriageRunSummary> {
  const gathered = await gatherOpenTickets(deps.workbench);
  logListingFailures(deps, gathered.failures);
  const now = deps.now?.() ?? new Date();
  sweepGuarded(deps, gathered.projects, now);
  await rerouteGuarded(deps, gathered.projects);
  const listed = triageCandidates(gathered.projects, triagedTicketIds(deps.db), undefined, undecidedFingerprints(deps.db))
    .filter((candidate) => activeHold(deps.db, candidate.ticket.id, now) === undefined && !isForegroundHandoff(candidate.ticket) && !isHalfReopened(deps.db, candidate.ticket.id));
  const cutover = listed.length === 0 ? NO_CUTOVER : await deps.authCutover();
  const handled = handledTicketIds(deps.db);
  const candidates = listed.filter((candidate) => !isLeftToOtherAgents(candidate.ticket, cutover, handled));
  const notStuck = candidates.filter((candidate) => !isStuck(deps.db, candidate.ticket.id, candidate.ticket.version));
  const workable = await withoutRecordedAnswers(
    deps, notStuck, triagedTicketIds(deps.db),
    (candidate) => hasExternalProvenance(candidate.ticket, cutover),
    (comment) => creatorNameBelievable({ createdByAuthenticated: comment.actorAuthenticated, createdAt: comment.createdAt }, cutover),
  );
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
  activeRuns: () => number;
  triage: () => Promise<TriageRunSummary>;
  sweepOnly?: () => Promise<void>;
}

export function createTriageRunner(deps: TriageRunnerDeps): JobRunner {
  return async () => {
    const decision = await deps.pacer.admit({ priority: TRIAGE_PRIORITY, activeRuns: deps.activeRuns() });
    if (!decision.allow) {
      try {
        await deps.sweepOnly?.();
      } catch (error) {
        appendEvent(deps.db, deps.redactor, { actor: TRIAGE_ACTOR, kind: 'error', payload: { stage: 'capability_sweep', message: errorMessage(error) } });
      }
      return { skipped: decision.reason };
    }
    await deps.triage();
    return 'ok';
  };
}
