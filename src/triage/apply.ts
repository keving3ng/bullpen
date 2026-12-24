import { WorkbenchError } from '../clients/workbench.js';
import type { WorkbenchClient, WorkbenchTaskDetail } from '../clients/workbench.js';
import { flattenDirectiveText } from '../directive-notice.js';
import { DECISION_TICKET_LABEL, MAX_ACCEPTANCE_CHARS, MAX_READING_ENTRY_CHARS } from './decision.js';
import type { DecisionFields, ReadingList, TriageDecision } from './decision.js';

/**
 * Applies a validated triage decision to Workbench: one PATCH under the ticket's version, then exactly one
 * comment saying what triage did (the ticket's audit trail). Nothing is commented when the PATCH fails.
 */

/** First line of acceptance criteria that triage wrote, so Kevin and coordinators can tell them apart. */
export const TRIAGE_ACCEPTANCE_MARKER = 'Added by triage (Tess):';
/** BULLPEN-72: heads the reading list triage appends to the description; a later triage replaces it. */
export const READING_LIST_MARKER = 'Reading list (added by triage (Tess); hints only):';
const BLOCKER_ACTION = 'Answer the triage question';
const COMMENT_PREFIX = 'Triage (Tess):';
const OPTION_SEPARATOR = ' / ';
const DECISION_TITLE_CHARS = 200;
const VERSION_CONFLICT_STATUS = 409;
const VERSION_CONFLICT_CODES: readonly string[] = ['stale_version', 'version_required'];

export type TriageWorkbench = Pick<WorkbenchClient, 'updateTicket' | 'comment' | 'createTicket'>;

/** Workbench field names this triage changed (for the event; never their values). */
export type ChangedField = 'status' | 'description' | 'acceptance' | 'work_type' | 'complexity' | 'depends_on' | 'blocker' | 'cancellation';

export type ApplyOutcome =
  /** `version` is the ticket's Workbench version right after triage's PATCH (a comment does not change it). */
  | { kind: 'applied'; fields: ChangedField[]; commented: boolean; version: number }
  | { kind: 'conflict' }
  | { kind: 'failed'; status: number; code: string | undefined };

type Patch = Record<string, unknown>;

/** A question or option goes to Workbench redacted, on one line, with double quotes made single, and capped. */
export function cleanModelText(text: string, redact: (text: string) => string, max?: number): string {
  return flattenDirectiveText(redact(text), max);
}

const ELLIPSIS = '…';

/** Acceptance criteria keep their lines (they are usually a list): redacted, trimmed and capped only. */
export function cleanAcceptance(text: string, redact: (text: string) => string): string {
  const clean = redact(text).trim();
  if (clean.length <= MAX_ACCEPTANCE_CHARS) return clean;
  return `${clean.slice(0, MAX_ACCEPTANCE_CHARS - ELLIPSIS.length)}${ELLIPSIS}`;
}

function cleanReadingList(list: ReadingList | undefined, redact: (text: string) => string): ReadingList | undefined {
  if (list === undefined) return undefined;
  const clean = (entries: string[]): string[] => entries.map((entry) => cleanModelText(entry, redact, MAX_READING_ENTRY_CHARS));
  return { startHere: clean(list.startHere), skip: clean(list.skip) };
}

function listLines(title: string, entries: readonly string[]): string[] {
  return entries.length === 0 ? [] : [title, ...entries.map((entry) => `- ${entry}`)];
}

/** The lines of an earlier triage's list: its heading, then "Start here:" / "Skip:" titles and "- " entries, to the first other line. */
const LIST_TITLES = new Set(['Start here:', 'Skip:']);

function endOfReadingList(lines: string[], markerLine: number): number {
  let end = markerLine + 1;
  while (end < lines.length) {
    const line = lines[end] ?? '';
    if (!LIST_TITLES.has(line) && !line.startsWith('- ')) break;
    end += 1;
  }
  return end;
}

/**
 * The description with a new reading list in place of the one an earlier triage wrote (BULLPEN-72). BULLPEN-87:
 * whatever someone wrote below that old list stays, after the new one. With no earlier list the new one is appended.
 */
export function withReadingList(description: string, list: ReadingList): string {
  const section = [READING_LIST_MARKER, ...listLines('Start here:', list.startHere), ...listLines('Skip:', list.skip)];
  const lines = description.split('\n');
  const markerLine = lines.lastIndexOf(READING_LIST_MARKER);
  const own = (markerLine === -1 ? description : lines.slice(0, markerLine).join('\n')).trimEnd();
  const below = markerLine === -1 ? '' : lines.slice(endOfReadingList(lines, markerLine)).join('\n').trim();
  return [own, section.join('\n'), below].filter((part) => part !== '').join('\n\n');
}

/** The decision with its model text cleaned as it will be written (so events and the brief match Workbench). */
export function cleanDecision(decision: TriageDecision, redact: (text: string) => string): TriageDecision {
  if (decision.action === 'duplicate') return decision;
  const acceptance = decision.fields.acceptance === undefined ? undefined : cleanAcceptance(decision.fields.acceptance, redact);
  const readingList = cleanReadingList(decision.fields.readingList, redact);
  const fields = { ...decision.fields, acceptance, ...(readingList === undefined ? {} : { readingList }) };
  if (decision.action === 'ready') return { ...decision, fields };
  return {
    ...decision,
    fields,
    question: cleanModelText(decision.question, redact),
    options: decision.options.map((option) => cleanModelText(option, redact)),
  };
}

function fieldPatch(ticket: WorkbenchTaskDetail, fields: DecisionFields, redact: (text: string) => string): Patch {
  const patch: Patch = {};
  const readingList = cleanReadingList(fields.readingList, redact);
  if (readingList !== undefined) patch['description'] = withReadingList(ticket.description, readingList);
  if (fields.acceptance !== undefined) patch['acceptance'] = `${TRIAGE_ACCEPTANCE_MARKER}\n${cleanAcceptance(fields.acceptance, redact)}`;
  if (fields.workType !== undefined) patch['work_type'] = fields.workType;
  if (fields.complexity !== undefined) patch['complexity'] = fields.complexity;
  // Workbench replaces the whole dependency list, so the ticket's own dependencies are always kept.
  if (fields.addDependsOn.length > 0) patch['depends_on'] = [...ticket.dependsOn, ...fields.addDependsOn];
  return patch;
}

function blockerFor(question: string): Record<string, unknown> {
  return { cause: 'user_input', reason: question, resolution: { owner: 'user', action: BLOCKER_ACTION, user_action: question } };
}

function duplicateReason(original: string): string {
  return `Duplicate of ${original} (triage)`;
}

/** The PATCH body (without version) for this decision. Never contains priority. */
export function triagePatch(ticket: WorkbenchTaskDetail, decision: TriageDecision, redact: (text: string) => string): Patch {
  if (decision.action === 'duplicate') {
    return { status: 'cancelled', cancellation: { resolution: 'duplicate', reason: duplicateReason(decision.duplicateOf) } };
  }
  const fields = fieldPatch(ticket, decision.fields, redact);
  if (decision.action === 'ready') return { status: 'ready', blocker: null, ...fields };
  // Kevin's blocker: a question for Kevin, and the provenance gate (a ticket from outside intake). An open point the
  // agent can decide never reaches here (applyOpenPoint).
  return { status: 'blocked', blocker: blockerFor(cleanModelText(decision.question, redact)), ...fields };
}

/**
 * An open point the agent can decide: a decision ticket (one per original, idempotent) holds it, and the original waits
 * on that ticket as a dependency. The decision ticket is never triaged, so it never files another.
 */
async function applyOpenPoint(
  workbench: TriageWorkbench,
  ticket: WorkbenchTaskDetail,
  decision: Extract<TriageDecision, { action: 'blocked' }>,
  redact: (text: string) => string,
): Promise<ApplyOutcome> {
  const question = cleanModelText(decision.question, redact);
  const options = decision.options.map((option) => cleanModelText(option, redact)).join(OPTION_SEPARATOR);
  let decisionTicket: { id: string };
  try {
    decisionTicket = await workbench.createTicket({
      projectId: ticket.projectId,
      title: `Decide: ${question}`.slice(0, DECISION_TITLE_CHARS),
      description: `Open point on ${ticket.id}: ${question}\nOptions: ${options}\nRecord a recommendation as a comment on ${ticket.id}, then update its spec.`,
      acceptance: `A recommendation for the open point is recorded as a comment on ${ticket.id}.`,
      labels: [DECISION_TICKET_LABEL],
      status: 'ready',
      idempotencyKey: `triage-decision:${ticket.id}`,
    });
  } catch (error) {
    return failureOf(error);
  }
  const fields = fieldPatch(ticket, decision.fields, redact);
  const blocker = {
    cause: 'dependency',
    reason: `Waiting on ${decisionTicket.id} for an open point: ${question}`,
    resolution: { owner: 'agent', action: `Answered by ${decisionTicket.id}`, task_id: decisionTicket.id },
  };
  // The decision ticket is added after the field changes, so a field patch that rewrites depends_on cannot drop it.
  const fieldDependsOn = fields['depends_on'] as string[] | undefined;
  const patch = { status: 'blocked', blocker, ...fields, depends_on: [...(fieldDependsOn ?? ticket.dependsOn), decisionTicket.id] };
  let version: number;
  try {
    version = (await workbench.updateTicket(ticket.id, ticket.version, patch)).version;
  } catch (error) {
    return failureOf(error);
  }
  const commented = await commentOrFalse(workbench, ticket.id, `${COMMENT_PREFIX} open point filed to ${decisionTicket.id} for an agent to decide: ${question} ${notesSentence(decision.fields)}`);
  return { kind: 'applied', fields: changedFields(patch), commented, version };
}

function fieldNotes(fields: DecisionFields): string[] {
  const notes: string[] = [];
  if (fields.readingList !== undefined) notes.push('added a reading list to the description (hints only)');
  if (fields.acceptance !== undefined) notes.push('added acceptance criteria (marked as added by triage)');
  if (fields.workType !== undefined) notes.push(`set work type ${fields.workType}`);
  if (fields.complexity !== undefined) notes.push(`set complexity ${fields.complexity}`);
  if (fields.addDependsOn.length > 0) notes.push(`added dependencies ${fields.addDependsOn.join(', ')}`);
  return notes;
}

function notesSentence(fields: DecisionFields): string {
  const notes = fieldNotes(fields);
  return notes.length === 0 ? 'No fields changed.' : `Also ${notes.join('; ')}.`;
}

/** The one comment triage leaves on the ticket. `wasReady`: the ticket was already Ready (BULLPEN-232). */
export function triageComment(decision: TriageDecision, redact: (text: string) => string, wasReady = false): string {
  if (decision.action === 'duplicate') return `${COMMENT_PREFIX} cancelled as a duplicate of ${decision.duplicateOf}. The original is ${decision.duplicateOf}.`;
  if (decision.action === 'ready') return `${COMMENT_PREFIX} first pass done, ${wasReady ? 'left in' : 'moved to'} Ready. ${notesSentence(decision.fields)}`;
  const options = decision.options.map((option) => cleanModelText(option, redact)).join(OPTION_SEPARATOR);
  return `${COMMENT_PREFIX} blocked on a question only Kevin can answer: ${cleanModelText(decision.question, redact)} Options: ${options}. ${notesSentence(decision.fields)}`;
}

function changedFields(patch: Patch): ChangedField[] {
  const order: ChangedField[] = ['status', 'description', 'acceptance', 'work_type', 'complexity', 'depends_on', 'blocker', 'cancellation'];
  return order.filter((field) => field in patch && patch[field] !== null);
}

function isVersionConflict(error: WorkbenchError): boolean {
  return error.status === VERSION_CONFLICT_STATUS && error.code !== undefined && VERSION_CONFLICT_CODES.includes(error.code);
}

function failureOf(error: unknown): ApplyOutcome {
  if (!(error instanceof WorkbenchError)) throw error;
  if (isVersionConflict(error)) return { kind: 'conflict' };
  return { kind: 'failed', status: error.status, code: error.code };
}

async function commentOrFalse(workbench: TriageWorkbench, id: string, body: string): Promise<boolean> {
  try {
    await workbench.comment(id, body);
    return true;
  } catch (error) {
    if (error instanceof WorkbenchError) return false;
    throw error;
  }
}

/** A Ready ticket whose ready decision changes no field: the PATCH would only restate its status. */
function isUnchangedReady(ticket: WorkbenchTaskDetail, patch: Patch): boolean {
  return ticket.status === 'ready' && (ticket.listedBlocker ?? null) === null && patch['status'] === 'ready' && Object.keys(patch).every((key) => key === 'status' || key === 'blocker');
}

/**
 * PATCHes the ticket under its listed version, then comments once. A version conflict (someone changed the
 * ticket since it was listed) or any other Workbench refusal leaves the ticket for a later run.
 */
export async function applyDecision(
  workbench: TriageWorkbench,
  ticket: WorkbenchTaskDetail,
  decision: TriageDecision,
  redact: (text: string) => string,
): Promise<ApplyOutcome> {
  if (decision.action === 'blocked' && !decision.provenance && decision.toKevin === false) return applyOpenPoint(workbench, ticket, decision, redact);
  const patch = triagePatch(ticket, decision, redact);
  const unchanged = isUnchangedReady(ticket, patch);
  let version = ticket.version;
  // BULLPEN-232: a Ready ticket that triage leaves as it is gets no PATCH (no new version, no race with a claim); only the comment.
  if (!unchanged) {
    try {
      version = (await workbench.updateTicket(ticket.id, ticket.version, patch)).version;
    } catch (error) {
      return failureOf(error);
    }
  }
  const commented = await commentOrFalse(workbench, ticket.id, triageComment(decision, redact, ticket.status === 'ready'));
  return { kind: 'applied', fields: unchanged ? [] : changedFields(patch), commented, version };
}
