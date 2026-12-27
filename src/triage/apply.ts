import { WorkbenchError } from '../clients/workbench.js';
import type { WorkbenchClient, WorkbenchTaskDetail } from '../clients/workbench.js';
import { flattenDirectiveText } from '../directive-notice.js';
import { MAX_ACCEPTANCE_CHARS, MAX_FOLLOW_UP_CHARS, MAX_READING_ENTRY_CHARS, UNDECIDED_ACTION, UNDECIDED_LABEL } from './decision.js';
import type { AgentDecision, DecisionFields, FollowUp, ReadingList, TriageDecision } from './decision.js';

export const TRIAGE_ACCEPTANCE_MARKER = 'Added by triage (Tess):';
export const READING_LIST_MARKER = 'Reading list (added by triage (Tess); hints only):';
export const COMMENT_FOLLOW_UP_TITLE = 'Acceptance items an agent cannot verify (they are not waived; the ticket text is unchanged):';
export const FOLLOW_UP_MARKER = 'Follow-up acceptance items (added by triage (Tess); an agent cannot verify these; they are not waived):';
const FOLLOW_UP_NEEDS_TEXT: Record<FollowUp['needs'], string> = {
  kevin_data: "Kevin's data", kevin_device: "Kevin's device", keys: 'keys', other_repo: 'another repo',
};
const BLOCKER_ACTION = 'Answer the triage question';
const COMMENT_PREFIX = 'Triage (Tess):';
const UNDECIDED_CHECK_SECONDS = 7 * 24 * 60 * 60;
const OPTION_SEPARATOR = ' / ';
const VERSION_CONFLICT_STATUS = 409;
const VERSION_CONFLICT_CODES: readonly string[] = ['stale_version', 'version_required'];

export type TriageWorkbench = Pick<WorkbenchClient, 'updateTicket' | 'comment'>;

export type ChangedField = 'status' | 'description' | 'acceptance' | 'work_type' | 'complexity' | 'depends_on' | 'blocker' | 'cancellation' | 'labels';

export type ApplyOutcome =
  | { kind: 'applied'; fields: ChangedField[]; commented: boolean; silent?: true; held?: true; version: number }
  | { kind: 'conflict' }
  | { kind: 'failed'; status: number; code: string | undefined };

type Patch = Record<string, unknown>;

export function cleanModelText(text: string, redact: (text: string) => string, max?: number): string {
  return flattenDirectiveText(redact(text), max);
}

const ELLIPSIS = '…';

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

const LIST_TITLES = new Set(['Start here:', 'Skip:']);
type OwnsLine = (line: string) => boolean;

const isReadingListLine: OwnsLine = (line) => LIST_TITLES.has(line) || line.startsWith('- ');

const isFollowUpLine: OwnsLine = (line) => line.startsWith('- ') && Object.values(FOLLOW_UP_NEEDS_TEXT).some((needs) => line.endsWith(` (needs ${needs})`));

function endOfSection(lines: string[], markerLine: number, owns: OwnsLine): number {
  let end = markerLine + 1;
  while (end < lines.length && owns(lines[end] ?? '')) end += 1;
  return end;
}

function withSection(description: string, marker: string, body: readonly string[], owns: OwnsLine): string {
  const section = [marker, ...body];
  const lines = description.split('\n');
  const markerLine = lines.lastIndexOf(marker);
  const own = (markerLine === -1 ? description : lines.slice(0, markerLine).join('\n')).trimEnd();
  const below = markerLine === -1 ? '' : lines.slice(endOfSection(lines, markerLine, owns)).join('\n').trim();
  return [own, section.join('\n'), below].filter((part) => part !== '').join('\n\n');
}

export function withReadingList(description: string, list: ReadingList): string {
  return withSection(description, READING_LIST_MARKER, [...listLines('Start here:', list.startHere), ...listLines('Skip:', list.skip)], isReadingListLine);
}

function cleanFollowUps(followUps: readonly FollowUp[], redact: (text: string) => string): FollowUp[] {
  return followUps.map(({ item, needs }) => ({ item: cleanModelText(item, redact, MAX_FOLLOW_UP_CHARS), needs }));
}

function followUpLines(followUps: readonly FollowUp[]): string[] {
  return followUps.map(({ item, needs }) => `- ${item} (needs ${FOLLOW_UP_NEEDS_TEXT[needs]})`);
}

function withFollowUps(description: string, followUps: readonly FollowUp[]): string {
  return withSection(description, FOLLOW_UP_MARKER, followUpLines(followUps), isFollowUpLine);
}

export function cleanDecision(decision: TriageDecision, redact: (text: string) => string): TriageDecision {
  if (decision.action === 'duplicate') return decision;
  const acceptance = decision.fields.acceptance === undefined ? undefined : cleanAcceptance(decision.fields.acceptance, redact);
  const readingList = cleanReadingList(decision.fields.readingList, redact);
  const followUps = decision.fields.followUps === undefined ? {} : { followUps: cleanFollowUps(decision.fields.followUps, redact) };
  const commentFollowUps = decision.fields.commentFollowUps === undefined ? {} : { commentFollowUps: cleanFollowUps(decision.fields.commentFollowUps, redact) };
  const fields = { ...decision.fields, acceptance, ...(readingList === undefined ? {} : { readingList }), ...followUps, ...commentFollowUps };
  if (decision.action === 'ready') return { ...decision, fields };
  return {
    ...decision,
    fields,
    question: cleanModelText(decision.question, redact),
    options: decision.options.map((option) => cleanModelText(option, redact)),
    ...(decision.recommended === undefined ? {} : { recommended: { option: cleanModelText(decision.recommended.option, redact), reason: cleanModelText(decision.recommended.reason, redact) } }),
  };
}

function fieldPatch(ticket: WorkbenchTaskDetail, fields: DecisionFields, redact: (text: string) => string): Patch {
  const patch: Patch = {};
  const readingList = cleanReadingList(fields.readingList, redact);
  if (readingList !== undefined) patch['description'] = withReadingList(ticket.description, readingList);
  if (fields.followUps !== undefined) {
    const base = typeof patch['description'] === 'string' ? patch['description'] : ticket.description;
    patch['description'] = withFollowUps(base, cleanFollowUps(fields.followUps, redact));
  }
  if (fields.acceptance !== undefined) patch['acceptance'] = `${TRIAGE_ACCEPTANCE_MARKER}\n${cleanAcceptance(fields.acceptance, redact)}`;
  if (fields.workType !== undefined) patch['work_type'] = fields.workType;
  if (fields.complexity !== undefined) patch['complexity'] = fields.complexity;
  if (fields.addDependsOn.length > 0) patch['depends_on'] = [...ticket.dependsOn, ...fields.addDependsOn];
  return patch;
}

function blockerFor(question: string): Record<string, unknown> {
  return { cause: 'user_input', reason: question, resolution: { owner: 'user', action: BLOCKER_ACTION, user_action: question } };
}

function duplicateReason(original: string): string {
  return `Duplicate of ${original} (triage)`;
}

function isHeldForLabels(decision: TriageDecision, wasReady: boolean, labelsUnreadable: boolean): boolean {
  return decision.action === 'ready' && labelsUnreadable && !wasReady;
}

export function triagePatch(ticket: WorkbenchTaskDetail, decision: TriageDecision, redact: (text: string) => string): Patch {
  if (decision.action === 'duplicate') {
    return { status: 'cancelled', cancellation: { resolution: 'duplicate', reason: duplicateReason(decision.duplicateOf) } };
  }
  const fields = fieldPatch(ticket, decision.fields, redact);
  const held = isHeldForLabels(decision, ticket.status === 'ready', ticket.labelsUnreadable === true);
  if (held) return { status: 'needs_spec', blocker: null, ...withoutTextFields(fields) };
  if (decision.action === 'ready') {
    return { status: 'ready', blocker: null, ...agentNote(ticket, fields, decision.agentDecision, redact), ...labelsWithoutUndecided(ticket) };
  }
  if (decision.toKevin === false && ticket.labelsUnreadable === true) {
    return { status: 'needs_spec', blocker: null, ...withoutTextFields(fields) };
  }
  if (decision.toKevin === false) {
    return { status: 'blocked', blocker: undecidedBlocker(cleanModelText(decision.question, redact)), labels: labelsWithUndecided(ticket), ...withoutTextFields(fields) };
  }
  return { status: 'blocked', blocker: blockerFor(cleanModelText(decision.question, redact)), ...fields, ...labelsWithoutUndecided(ticket) };
}

function withoutTextFields(fields: Patch): Patch {
  const { description: _description, acceptance: _acceptance, ...rest } = fields;
  return rest;
}

function agentNote(ticket: WorkbenchTaskDetail, fields: Patch, decided: AgentDecision | undefined, redact: (text: string) => string): Patch {
  if (decided === undefined) return fields;
  const base = typeof fields['description'] === 'string' ? fields['description'] : ticket.description;
  const note = `Tess decided an open point (${cleanModelText(decided.question, redact)}): ${cleanModelText(decided.option, redact)}. Reason: ${cleanModelText(decided.reason, redact)}`;
  return { ...fields, description: `${base}\n\n${note}` };
}

function labelsWithUndecided(ticket: WorkbenchTaskDetail): string[] {
  return ticket.labels.includes(UNDECIDED_LABEL) ? ticket.labels : [...ticket.labels, UNDECIDED_LABEL];
}

function labelsWithoutUndecided(ticket: WorkbenchTaskDetail): Patch {
  if (ticket.labelsUnreadable === true || !ticket.labels.includes(UNDECIDED_LABEL)) return {};
  return { labels: ticket.labels.filter((label) => label !== UNDECIDED_LABEL) };
}

function undecidedBlocker(question: string): Record<string, unknown> {
  return {
    cause: 'verification',
    reason: `Tess could not choose on an open point: ${question}`,
    check_after: Math.floor(Date.now() / 1000) + UNDECIDED_CHECK_SECONDS,
    resolution: { owner: 'agent', action: UNDECIDED_ACTION, condition: { kind: 'hold_cleared', label: UNDECIDED_LABEL } },
  };
}

function fieldNotes(fields: DecisionFields): string[] {
  const notes: string[] = [];
  if (fields.readingList !== undefined) notes.push('added a reading list to the description (hints only)');
  if (fields.acceptance !== undefined) notes.push('added acceptance criteria (marked as added by triage)');
  if (fields.followUps !== undefined) notes.push(`noted ${fields.followUps.length} acceptance item(s) an agent cannot verify as follow-up in the description`);
  if (fields.workType !== undefined) notes.push(`set work type ${fields.workType}`);
  if (fields.complexity !== undefined) notes.push(`set complexity ${fields.complexity}`);
  if (fields.addDependsOn.length > 0) notes.push(`added dependencies ${fields.addDependsOn.join(', ')}`);
  return notes;
}

function notesSentence(fields: DecisionFields): string {
  const notes = fieldNotes(fields);
  return notes.length === 0 ? 'No fields changed.' : `Also ${notes.join('; ')}.`;
}

function withoutTextNotes(fields: DecisionFields): DecisionFields {
  const { followUps: _followUps, ...rest } = fields;
  return { ...rest, acceptance: undefined, readingList: undefined };
}

function agentComment(decided: AgentDecision | undefined, redact: (text: string) => string): string {
  if (decided === undefined) return '';
  return `Decided the open point as ${cleanModelText(decided.option, redact)}: ${cleanModelText(decided.reason, redact)} `;
}

function commentFollowUpsOf(decision: TriageDecision): readonly FollowUp[] {
  return decision.action === 'duplicate' ? [] : decision.fields.commentFollowUps ?? [];
}

export function triageComment(decision: TriageDecision, redact: (text: string) => string, wasReady = false, labelsUnreadable = false): string {
  const outcome = outcomeComment(decision, redact, wasReady, labelsUnreadable);
  const followUps = cleanFollowUps(commentFollowUpsOf(decision), redact);
  return followUps.length === 0 ? outcome : `${outcome}\n\n${[COMMENT_FOLLOW_UP_TITLE, ...followUpLines(followUps)].join('\n')}`;
}

function outcomeComment(decision: TriageDecision, redact: (text: string) => string, wasReady: boolean, labelsUnreadable: boolean): string {
  if (decision.action === 'duplicate') return `${COMMENT_PREFIX} cancelled as a duplicate of ${decision.duplicateOf}. The original is ${decision.duplicateOf}.`;
  if (isHeldForLabels(decision, wasReady, labelsUnreadable)) return `${COMMENT_PREFIX} first pass done, but the ticket's labels could not be read, so it stays in needs-spec until its text changes or they can be read. ${notesSentence(withoutTextNotes(decision.fields))}`;
  if (decision.action === 'ready') return `${COMMENT_PREFIX} first pass done, ${wasReady ? 'left in' : 'moved to'} Ready. ${agentComment(decision.agentDecision, redact)}${notesSentence(decision.fields)}`;
  const options = decision.options.map((option) => cleanModelText(option, redact)).join(OPTION_SEPARATOR);
  if (decision.heldBack !== undefined) {
    return `${COMMENT_PREFIX} decided an open point, but this project's tickets take no triage text, so the decision is not written in. Held until the ticket's text changes, and not dispatched meanwhile. Open point: ${cleanModelText(decision.heldBack.question, redact)} Decision: ${cleanModelText(decision.heldBack.option, redact)}. Reason: ${cleanModelText(decision.heldBack.reason, redact)}`;
  }
  if (decision.toKevin === false && labelsUnreadable) return `${COMMENT_PREFIX} could not choose on an open point, and the ticket's labels could not be read, so it stays in needs-spec until its text changes or they can be read: ${cleanModelText(decision.question, redact)} Options: ${options}. ${notesSentence(withoutTextNotes(decision.fields))}`;
  if (decision.toKevin === false) return `${COMMENT_PREFIX} could not choose on an open point, so the ticket is blocked until its text changes: ${cleanModelText(decision.question, redact)} Options: ${options}. ${notesSentence(withoutTextNotes(decision.fields))}`;
  return `${COMMENT_PREFIX} blocked on a question only Kevin can answer: ${cleanModelText(decision.question, redact)} Options: ${options}. ${notesSentence(decision.fields)}`;
}

function changedFields(patch: Patch): ChangedField[] {
  const order: ChangedField[] = ['status', 'description', 'acceptance', 'work_type', 'complexity', 'depends_on', 'blocker', 'cancellation', 'labels'];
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

function isUnchangedReady(ticket: WorkbenchTaskDetail, patch: Patch): boolean {
  return ticket.status === 'ready' && (ticket.listedBlocker ?? null) === null && patch['status'] === 'ready' && Object.keys(patch).every((key) => key === 'status' || key === 'blocker');
}

export async function applyDecision(
  workbench: TriageWorkbench,
  ticket: WorkbenchTaskDetail,
  decisionAsModeled: TriageDecision,
  redact: (text: string) => string,
): Promise<ApplyOutcome> {
  const decision = decisionAsModeled;
  const patch = triagePatch(ticket, decision, redact);
  const unchanged = isUnchangedReady(ticket, patch);
  let version = ticket.version;
  if (!unchanged) {
    try {
      version = (await workbench.updateTicket(ticket.id, ticket.version, patch)).version;
    } catch (error) {
      return failureOf(error);
    }
  }
  const wasReady = ticket.status === 'ready';
  const labelsUnreadable = ticket.labelsUnreadable === true;
  const silent = unchanged && commentFollowUpsOf(decision).length === 0;
  const commented = !silent && await commentOrFalse(workbench, ticket.id, triageComment(decision, redact, wasReady, labelsUnreadable));
  return { kind: 'applied', fields: unchanged ? [] : changedFields(patch), commented, ...(silent ? { silent: true } : {}), ...(isHeldForLabels(decision, wasReady, labelsUnreadable) ? { held: true } : {}), version };
}
