import type { KevinQuestion } from '../blockers/format.js';
import { WorkbenchError } from '../clients/workbench.js';
import type { WorkbenchClient, WorkbenchQuestionClient, WorkbenchTaskDetail, WorkbenchTicket } from '../clients/workbench.js';
import { flattenDirectiveText } from '../directive-notice.js';
import { MAX_ACCEPTANCE_CHARS, MAX_FOLLOW_UP_CHARS, MAX_READING_ENTRY_CHARS, UNDECIDED_ACTION, UNDECIDED_LABEL } from './decision.js';
import type { AgentDecision, DecisionFields, FollowUp, ReadingList, TriageDecision } from './decision.js';
import { staysStoppedBlocker, TAP_ACTION } from '../kevin-hold.js';
import { QUESTION_PENDING_LABEL } from '../ask-first-labels.js';
import { ticketTextFingerprint } from './select.js';
import { errorMessage } from '../errors.js';
import { closingStatus, isHoldOption } from '../leon/ticket-decisions.js';

export const TRIAGE_ACCEPTANCE_MARKER = 'Added by triage (Tess):';
export const READING_LIST_MARKER = 'Reading list (added by triage (Tess); hints only):';
export const COMMENT_FOLLOW_UP_TITLE = 'Acceptance items an agent cannot verify (they are not waived; the ticket text is unchanged):';
export const FOLLOW_UP_MARKER = 'Follow-up acceptance items (added by triage (Tess); an agent cannot verify these; they are not waived):';
const FOLLOW_UP_NEEDS_TEXT: Record<FollowUp['needs'], string> = {
  kevin_data: "Kevin's data", kevin_device: "Kevin's device", keys: 'keys', other_repo: 'another repo',
};
const QUESTION_LEASE_SECONDS = 300;
const MAX_QUESTION_CHARS = 1000;
const MAX_OPTION_CHARS = 200;
const MAX_OPTIONS = 4;
const MIN_OPTIONS = 2;
export const COMMENT_PREFIX = 'Triage (Tess):';
const UNDECIDED_CHECK_SECONDS = 7 * 24 * 60 * 60;
const OPTION_SEPARATOR = ' / ';
const VERSION_CONFLICT_STATUS = 409;
const VERSION_CONFLICT_CODES: readonly string[] = ['stale_version', 'version_required'];

export type TriageWorkbench = Pick<WorkbenchClient, 'getTicket' | 'updateTicket' | 'comment' | 'claim' | 'release'>;

type Question = Extract<TriageDecision, { action: 'blocked' }>;

export type ChangedField = 'status' | 'description' | 'acceptance' | 'work_type' | 'complexity' | 'depends_on' | 'blocker' | 'cancellation' | 'labels';

export type ApplyOutcome =
  | { kind: 'applied'; fields: ChangedField[]; commented: boolean; silent?: true; held?: true; version: number; asked?: 'filed' | 'answered' | 'tapped' | 'parked'; parkedFingerprint?: string }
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
    ...(decision.proceeds === undefined ? {} : { proceeds: decision.proceeds.map((option) => cleanModelText(option, redact)) }),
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

function tapBlocker(question: string): Record<string, unknown> {
  return staysStoppedBlocker(question, new Date(), TAP_ACTION, 'user_input');
}

function kevinsQuestion(decision: TriageDecision): Question | undefined {
  return decision.action === 'blocked' && decision.toKevin !== false && !decision.provenance ? decision : undefined;
}

function duplicateReason(original: string): string {
  return `Duplicate of ${original} (triage)`;
}

function isHeldForLabels(decision: TriageDecision, wasReady: boolean, labelsUnreadable: boolean): boolean {
  return decision.action === 'ready' && labelsUnreadable && !wasReady;
}

export function triagePatch(ticket: WorkbenchTaskDetail, decision: TriageDecision, redact: (text: string) => string, canAsk = true): Patch {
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
  if (canAsk && askableQuestion(ticket, decision, redact) !== undefined) return { status: 'ready', blocker: null, ...fields, labels: [...settledLabels(ticket.labels), QUESTION_PENDING_LABEL] };
  return { status: 'blocked', blocker: tapBlocker(cleanModelText(decision.question, redact)), ...fields, ...labelsWithoutUndecided(ticket) };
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

function settledLabels(labels: readonly string[]): string[] {
  return labels.filter((label) => label !== UNDECIDED_LABEL && label !== QUESTION_PENDING_LABEL);
}

function labelsWithoutUndecided(ticket: WorkbenchTaskDetail): Patch {
  const settled = settledLabels(ticket.labels);
  if (ticket.labelsUnreadable === true || settled.length === ticket.labels.length) return {};
  return { labels: settled };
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
  return withCommentFollowUps(outcomeComment(decision, redact, wasReady, labelsUnreadable), decision, redact);
}

function withCommentFollowUps(outcome: string, decision: TriageDecision, redact: (text: string) => string): string {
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

export function isVersionConflict(error: WorkbenchError): boolean {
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

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - ELLIPSIS.length)}${ELLIPSIS}`;
}

function kevinQuestionOf(decision: Question, redact: (text: string) => string): KevinQuestion | undefined {
  if (decision.recommended === undefined) return undefined;
  const label = (option: string): string => clip(cleanModelText(option, redact), MAX_OPTION_CHARS).trim();
  const recommendation = label(decision.recommended.option);
  const options = [...new Set([recommendation, ...decision.options.map(label)])].filter((option) => option !== '').slice(0, MAX_OPTIONS);
  const why = `Triage could not settle this from the ticket. It recommends ${recommendation}: ${cleanModelText(decision.recommended.reason, redact)}`;
  if (options.length < MIN_OPTIONS || recommendation === '') return undefined;
  const proceeds = (decision.proceeds ?? []).map(label);
  return { what: clip(cleanModelText(decision.question, redact), MAX_QUESTION_CHARS), why: clip(why, MAX_QUESTION_CHARS), recommendation, kind: decision.kind ?? 'hands_on', options, proceeds };
}

function askableQuestion(ticket: WorkbenchTaskDetail, decision: TriageDecision, redact: (text: string) => string): Question | undefined {
  const question = kevinsQuestion(decision);
  if (question === undefined || ticket.labelsUnreadable === true) return undefined;
  return kevinQuestionOf(question, redact) === undefined ? undefined : question;
}

const ALREADY_DECIDED = 'Kevin already decided this';
const DECIDED_SEPARATOR = `${ALREADY_DECIDED}: `;
const NOT_BUILDING = /\b(?:no|not|never|none|nothing|don'?t|won'?t|close|cancel|drop|delete|remove|discard|abandon|skip|wait|hold|defer|later|keep|leave)\b/i;
const ANSWERED_RELEASE_REASON = 'Kevin already answered this question';

function isAlreadyDecided(error: unknown): boolean {
  return error instanceof WorkbenchError && error.status === VERSION_CONFLICT_STATUS && error.message.startsWith(ALREADY_DECIDED);
}

export function stopsTheWork(option: string, ticketId: string): boolean {
  const worded = option.replaceAll('\u2019', "'");
  return isHoldOption(worded) || NOT_BUILDING.test(worded) || closingStatus(worded, ticketId) !== undefined;
}

function comparable(label: string): string {
  return label.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

function wasAnsweredToGoAhead(error: unknown, question: KevinQuestion | undefined, ticketId: string): boolean {
  if (question === undefined || !isAlreadyDecided(error)) return false;
  const outcome = comparable(errorMessage(error).slice(DECIDED_SEPARATOR.length));
  if (stopsTheWork(outcome, ticketId)) return false;
  return (question.proceeds ?? []).some((label) => comparable(label) === outcome);
}

type Asked = { asked: 'filed'; ticket: WorkbenchTicket } | { asked: 'answered'; ticket: WorkbenchTicket } | { asked: 'tapped'; ticket: WorkbenchTicket } | { asked: 'parked'; refusal: string; ticket: WorkbenchTicket };

async function rewrite(workbench: TriageWorkbench, id: string, patch: Patch, claimToken?: string, extraLabels: readonly string[] = []): Promise<WorkbenchTicket> {
  const ticket = await workbench.getTicket(id);
  const labels = ticket.labels === undefined ? {} : { labels: [...new Set([...settledLabels(ticket.labels), ...extraLabels])] };
  return workbench.updateTicket(id, ticket.version, { ...patch, ...labels }, claimToken);
}

async function askKevin(workbench: TriageWorkbench, questions: WorkbenchQuestionClient, id: string, decision: Question, redact: (text: string) => string): Promise<Asked> {
  const text = cleanModelText(decision.question, redact);
  let claimToken: string;
  try {
    claimToken = (await workbench.claim(id, QUESTION_LEASE_SECONDS)).claimToken;
  } catch (error) {
    console.warn(`${id}: could not claim the ticket to ask Kevin, so he is asked by tap: ${redact(errorMessage(error))}`);
    return { asked: 'tapped', ticket: await rewrite(workbench, id, { status: 'blocked', blocker: tapBlocker(text) }) };
  }
  let question: KevinQuestion | undefined;
  try {
    question = kevinQuestionOf(decision, redact);
    if (question === undefined) throw new Error('no question could be put together');
    await questions.fileQuestion(id, claimToken, question);
  } catch (error) {
    if (wasAnsweredToGoAhead(error, question, id)) {
      await workbench.release(id, claimToken, ANSWERED_RELEASE_REASON);
      return { asked: 'answered', ticket: await rewrite(workbench, id, {}) };
    }
    const refusal = redact(errorMessage(error));
    return { asked: 'parked', refusal, ticket: await rewrite(workbench, id, { status: 'blocked', blocker: undecidedBlocker(text) }, claimToken, [UNDECIDED_LABEL]) };
  }
  return { asked: 'filed', ticket: await workbench.getTicket(id) };
}

function askedLead(asked: Exclude<Asked, { asked: 'tapped' }>): string {
  if (asked.asked === 'answered') return 'Kevin already answered this, so it was not asked again and the ticket stays in Ready';
  if (asked.asked === 'filed') return 'asked Kevin; a second agent checks the question before he sees it';
  return `could not put an open point to Kevin (${asked.refusal}), so the ticket is blocked until its text changes`;
}

function askedComment(decision: Question, asked: Exclude<Asked, { asked: 'tapped' }>, redact: (text: string) => string): string {
  const question = cleanModelText(decision.question, redact);
  const options = decision.options.map((option) => cleanModelText(option, redact)).join(OPTION_SEPARATOR);
  const lead = askedLead(asked);
  return `${COMMENT_PREFIX} ${lead}: ${question} Options: ${options}. ${notesSentence(decision.fields)}`;
}

interface Written {
  version: number;
  asked?: Asked;
}

async function writeDecision(
  workbench: TriageWorkbench,
  ticket: WorkbenchTaskDetail,
  patch: Patch,
  forKevin: Question | undefined,
  redact: (text: string) => string,
  questions: WorkbenchQuestionClient | undefined,
): Promise<Written> {
  const { version } = await workbench.updateTicket(ticket.id, ticket.version, patch);
  if (forKevin === undefined || questions === undefined) return { version };
  return { version, asked: await askKevin(workbench, questions, ticket.id, forKevin, redact) };
}

function filingOf(asked: Asked): { asked: Asked['asked']; version?: number; parkedFingerprint?: string } {
  const { version } = asked.ticket;
  return asked.asked === 'parked' ? { asked: asked.asked, version, parkedFingerprint: ticketTextFingerprint(asked.ticket) } : { asked: asked.asked, version };
}

export async function applyDecision(
  workbench: TriageWorkbench,
  ticket: WorkbenchTaskDetail,
  decisionAsModeled: TriageDecision,
  redact: (text: string) => string,
  questions?: WorkbenchQuestionClient,
): Promise<ApplyOutcome> {
  const decision = decisionAsModeled;
  const patch = triagePatch(ticket, decision, redact, questions !== undefined);
  const unchanged = isUnchangedReady(ticket, patch);
  let written: Written = { version: ticket.version };
  if (!unchanged) {
    try {
      written = await writeDecision(workbench, ticket, patch, askableQuestion(ticket, decision, redact), redact, questions);
    } catch (error) {
      return failureOf(error);
    }
  }
  const { version, asked } = written;
  const wasReady = ticket.status === 'ready';
  const labelsUnreadable = ticket.labelsUnreadable === true;
  const silent = unchanged && commentFollowUpsOf(decision).length === 0;
  const forKevin = kevinsQuestion(decision);
  const comment = asked !== undefined && asked.asked !== 'tapped' && forKevin !== undefined ? withCommentFollowUps(askedComment(forKevin, asked, redact), decision, redact) : triageComment(decision, redact, wasReady, labelsUnreadable);
  const commented = !silent && await commentOrFalse(workbench, ticket.id, comment);
  const filing = asked === undefined ? {} : filingOf(asked);
  return { kind: 'applied', fields: unchanged ? [] : changedFields(patch), commented, ...(silent ? { silent: true } : {}), ...(isHeldForLabels(decision, wasReady, labelsUnreadable) ? { held: true } : {}), version, ...filing };
}
