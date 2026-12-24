import { z } from 'zod';
import type { WorkbenchTaskDetail } from '../clients/workbench.js';
import type { AuthCutover } from '../creator-auth.js';
import { hasExternalProvenance } from './provenance.js';
import { orderWithRecommendation } from './recommendation.js';
import type { Recommendation } from './recommendation.js';
import { MAX_COMPLEXITY, MIN_COMPLEXITY } from './complexity.js';

/**
 * Tess's decision for one needs_spec ticket. The model submits it through submit_decision; it is untrusted.
 * Code validates it here against Workbench's own state and only a valid decision is applied (apply.ts).
 *
 * Priority: Workbench stores a priority on every ticket (create defaults it to P2 and validation requires
 * 0-3), so there is never an unset priority and triage never changes one. A submitted priority is checked
 * for shape and otherwise ignored. Work type: Workbench defaults it to `planned`. BULLPEN-282: on a ticket whose
 * content is Kevin's (no external provenance), Tess's experimental or research replaces that default, as the
 * ticket's own intent; a work type a person chose (experimental, research, proposal) is never replaced.
 *
 * BULLPEN-230: idea and proposal tickets (the ticket's own signals, isIdeaSignalled) get work_type proposal, replacing Workbench's default
 * `planned`, and a blocked decision on one is kept only when the model states its answer changes what gets
 * built (changes_what_gets_built: true); otherwise it becomes ready with no question. Ideas were often
 * superseded before Kevin answered, so the question was wasted. The model's work_type never makes a ticket an idea:
 * it may fill a missing work type (proposal included), but it never replaces a valid one or turns blocked into ready.
 *
 * Duplicate and dependency targets must be open tickets of the same project without external provenance
 * (outside text must not steer another ticket), and a duplicate's original must be older than the ticket.
 */

export const TRIAGE_ACTIONS = ['ready', 'duplicate', 'blocked'] as const;
export const TRIAGE_WORK_TYPES = ['planned', 'experimental', 'research', 'proposal'] as const;
export const MAX_ACCEPTANCE_CHARS = 4000;
export const MAX_QUESTION_CHARS = 300;
export const MAX_OPTION_CHARS = 40;
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 4;
/** BULLPEN-72 reading list: at most this many entries per list, each this long (a path or a short phrase). */
export const MAX_READING_ENTRIES = 8;
export const MAX_READING_ENTRY_CHARS = 120;
const MAX_TICKET_ID_CHARS = 100;
const MAX_DEPENDENCIES = 20;
const MAX_MODEL_SELECTION_CHARS = 500;
const MIN_PRIORITY = 0;
const MAX_PRIORITY = 3;

export type TriageAction = (typeof TRIAGE_ACTIONS)[number];
export type TriageWorkType = (typeof TRIAGE_WORK_TYPES)[number];

export const SUBMIT_DECISION_SHAPE = {
  action: z.enum(TRIAGE_ACTIONS).describe('ready: first pass done; duplicate: an exact duplicate of another open ticket; blocked: only a real question that only Kevin can answer'),
  duplicate_of: z.string().min(1).max(MAX_TICKET_ID_CHARS).optional().describe('Required for duplicate: the id of the older open ticket this one duplicates'),
  acceptance: z.string().max(MAX_ACCEPTANCE_CHARS).optional().describe('Acceptance criteria; used only when the ticket has none'),
  priority: z.number().int().min(MIN_PRIORITY).max(MAX_PRIORITY).optional().describe('0-3; Bullpen never changes a priority already set'),
  work_type: z.enum(TRIAGE_WORK_TYPES).optional(),
  complexity: z.number().int().min(MIN_COMPLEXITY).max(MAX_COMPLEXITY).optional().describe('1-10 by the complexity rubric; Bullpen sets it only when the ticket has none'),
  depends_on: z.array(z.string().min(1).max(MAX_TICKET_ID_CHARS)).max(MAX_DEPENDENCIES).optional().describe('Ids of open tickets in this project that must be done first'),
  question: z.string().max(MAX_QUESTION_CHARS).optional().describe('Required for blocked: one short question for Kevin'),
  changes_what_gets_built: z.boolean().optional().describe('Required true for blocked on an idea or proposal ticket: the answer changes what gets built. Otherwise the ticket goes ready as a proposal with no question'),
  options: z.array(z.string().min(1).max(MAX_OPTION_CHARS)).min(MIN_OPTIONS).max(MAX_OPTIONS).optional().describe('Required for blocked: 2-4 short answer labels'),
  to_kevin: z.boolean().optional().describe('For blocked: true only for money, player data, security, access or logins, going public, or product direction. False: you decide it (choice and choice_reason); if you cannot choose, leave choice out. Missing counts as true.'),
  choice: z.number().int().min(0).max(MAX_OPTIONS - 1).optional().describe('For blocked with to_kevin false: the 0-based index of the option you chose'),
  choice_reason: z.string().max(MAX_QUESTION_CHARS).optional().describe('For blocked with to_kevin false: why you chose it, one or two sentences'),
  recommended: z.number().int().min(0).max(MAX_OPTIONS - 1).optional().describe('For blocked sent to Kevin (to_kevin true or missing): the 0-based index of the option you recommend. Required there: a question without it is not sent.'),
  recommended_reason: z.string().max(MAX_QUESTION_CHARS).optional().describe('For blocked sent to Kevin: one line saying why you recommend that option'),
  start_here: z.array(z.string().max(MAX_READING_ENTRY_CHARS)).max(MAX_READING_ENTRIES).optional().describe('Only when asked: files and docs the coordinator should read first'),
  skip: z.array(z.string().max(MAX_READING_ENTRY_CHARS)).max(MAX_READING_ENTRIES).optional().describe('Only when asked: generated files, large fixtures and unrelated areas the coordinator need not read'),
  model_selection: z.string().max(MAX_MODEL_SELECTION_CHARS).optional().describe('Optional note on which model should work this; not acted on yet'),
};
const SUBMIT_DECISION_SCHEMA = z.object(SUBMIT_DECISION_SHAPE);

/** Ticket fields a ready or blocked decision may fill in. Undefined or empty means "leave as is". */
export interface DecisionFields {
  acceptance: string | undefined;
  workType: TriageWorkType | undefined;
  /** New dependency ids only (upper case), never ones the ticket already has. */
  addDependsOn: string[];
  /** BULLPEN-233: Tess's rubric score, only when the ticket has no complexity yet. */
  complexity?: number;
  /** BULLPEN-72 trial: hints for the coordinator, written into the description. Undefined: none (or the project is not in the trial). */
  readingList?: ReadingList | undefined;
}

export interface ReadingList {
  startHere: string[];
  skip: string[];
}

/** An open point the agent decided: the option chosen and why. Written into the ticket's spec as Tess's decision, never as Kevin's approval. */
export interface AgentDecision {
  question: string;
  option: string;
  reason: string;
}

/** On a blocked ticket with an open point the agent could not decide (toKevin false). The ticket waits until its text changes. */
export const UNDECIDED_LABEL = 'triage-undecided';
/** The blocker action Tess writes when it cannot decide; a ticket is re-triaged only while it still carries this blocker. */
export const UNDECIDED_ACTION = 'Tess decides when the ticket text changes; the weekly check lists it';

export type TriageDecision =
  | { action: 'ready'; fields: DecisionFields; agentDecision?: AgentDecision }
  /** `provenance` marks the code-written "came from outside" question (provenance.ts), not the model's. toKevin false: the agent's own open point. */
  | { action: 'blocked'; fields: DecisionFields; question: string; options: string[]; provenance: boolean; toKevin?: boolean; heldBack?: AgentDecision; recommended?: Recommendation }
  | { action: 'duplicate'; duplicateOf: string };

/** Category names only: no model text is kept for a rejected decision. */
export type InvalidDecisionReason = 'schema' | 'duplicate_target' | 'missing_question' | 'missing_recommendation';

export type DecisionValidation = { ok: true; decision: TriageDecision } | { ok: false; reason: InvalidDecisionReason };

export interface DecisionContext {
  ticket: WorkbenchTaskDetail;
  /** The project's open tickets (not done, not cancelled, not cancelled earlier in this run), by upper-case id. */
  openTickets: ReadonlyMap<string, WorkbenchTaskDetail>;
  /** Workbench's auth cutover for this run (BENCH-85): who counts as a trusted creator. */
  cutover: AuthCutover;
  /** BULLPEN-72: the ticket's project is in the reading-list trial. Absent or false: a submitted list is dropped. */
  readingList?: boolean;
}

type ParsedDecision = z.output<typeof SUBMIT_DECISION_SCHEMA>;

function isWorkType(value: string): value is TriageWorkType {
  return (TRIAGE_WORK_TYPES as readonly string[]).includes(value);
}

/** Another open ticket of the same project whose own content did not come from outside. */
function trustedOtherTicket(context: DecisionContext, id: string): WorkbenchTaskDetail | undefined {
  if (id === context.ticket.id.toUpperCase()) return undefined;
  const other = context.openTickets.get(id);
  if (other === undefined || hasExternalProvenance(other, context.cutover)) return undefined;
  return other;
}

function acceptanceToAdd(context: DecisionContext, parsed: ParsedDecision): string | undefined {
  if (context.ticket.acceptance.trim() !== '') return undefined;
  const acceptance = parsed.acceptance?.trim() ?? '';
  return acceptance === '' ? undefined : acceptance;
}

const IDEA_WORDS = ['idea', 'proposal'];
const IDEA_TITLE = /^\s*(?:idea|proposal)\b/i;
/** Workbench's default work type: an idea ticket carrying it was never classified by a person. */
const DEFAULT_WORK_TYPE = 'planned';

/**
 * BULLPEN-230: the ticket's own signals (its work type, labels, title) decide an idea; the model's work_type is never
 * read here. workTypeToSet still fills a missing or invalid work type from the model's word, proposal included, but
 * that never turns a blocked decision into ready (BULLPEN-246).
 */
function isIdeaSignalled(ticket: WorkbenchTaskDetail): boolean {
  if (ticket.workType === 'proposal') return true;
  if (ticket.labels.some((label) => IDEA_WORDS.includes(label.trim().toLowerCase()))) return true;
  return IDEA_TITLE.test(ticket.title);
}

/**
 * BULLPEN-282: what Tess may write over Workbench's default `planned`. Never proposal: the model's word never makes a
 * ticket an idea (BULLPEN-230), and an idea's work type changes how its next triage treats a question.
 */
const INTENT_WORK_TYPES: readonly TriageWorkType[] = ['experimental', 'research'];

function workTypeToSet(context: DecisionContext, parsed: ParsedDecision): TriageWorkType | undefined {
  const current = context.ticket.workType;
  if (isIdeaSignalled(context.ticket)) return current === '' || current === DEFAULT_WORK_TYPE || !isWorkType(current) ? 'proposal' : undefined;
  if (!isWorkType(current)) return parsed.work_type;
  const intent = parsed.work_type;
  if (current !== DEFAULT_WORK_TYPE || intent === undefined || !INTENT_WORK_TYPES.includes(intent)) return undefined;
  // Outside text must not steer how a ticket is worked: only a ticket whose content is Kevin's gets Tess's classification.
  return hasExternalProvenance(context.ticket, context.cutover) ? undefined : intent;
}

/** Unknown, closed, external, other-project, self and already-present ids are dropped. */
function dependenciesToAdd(context: DecisionContext, parsed: ParsedDecision): string[] {
  const existing = new Set(context.ticket.dependsOn);
  const requested = (parsed.depends_on ?? []).map((id) => id.trim().toUpperCase());
  return [...new Set(requested)].filter((id) => trustedOtherTicket(context, id) !== undefined && !existing.has(id));
}

function entries(list: readonly string[] | undefined): string[] {
  return [...new Set((list ?? []).map((entry) => entry.trim()).filter((entry) => entry !== ''))];
}

/** Kept only for a project in the trial, and only when at least one list has an entry. */
function readingListOf(context: DecisionContext, parsed: ParsedDecision): ReadingList | undefined {
  if (context.readingList !== true) return undefined;
  const list = { startHere: entries(parsed.start_here), skip: entries(parsed.skip) };
  return list.startHere.length === 0 && list.skip.length === 0 ? undefined : list;
}

function fieldsOf(context: DecisionContext, parsed: ParsedDecision): DecisionFields {
  const fields: DecisionFields = {
    acceptance: acceptanceToAdd(context, parsed),
    workType: workTypeToSet(context, parsed),
    addDependsOn: dependenciesToAdd(context, parsed),
  };
  if (parsed.complexity !== undefined && context.ticket.complexity === undefined) fields.complexity = parsed.complexity;
  const readingList = readingListOf(context, parsed);
  if (readingList !== undefined) fields.readingList = readingList;
  return fields;
}

/** The original must be an older, trusted, open ticket of the same project. */
function duplicateDecision(context: DecisionContext, parsed: ParsedDecision): DecisionValidation {
  const target = parsed.duplicate_of?.trim().toUpperCase() ?? '';
  const original = trustedOtherTicket(context, target);
  if (original === undefined || original.createdAt >= context.ticket.createdAt) return { ok: false, reason: 'duplicate_target' };
  return { ok: true, decision: { action: 'duplicate', duplicateOf: target } };
}

/** Tess's indexes count blank options too, so each is mapped onto the cleaned list. */
function cleanedIndex(parsed: ParsedDecision, options: readonly string[], index: number | undefined): number | undefined {
  const picked = index === undefined ? undefined : parsed.options?.[index]?.trim();
  return picked === undefined || picked === '' ? undefined : options.indexOf(picked);
}

function blockedDecision(context: DecisionContext, parsed: ParsedDecision): DecisionValidation {
  const question = parsed.question?.trim() ?? '';
  const options = (parsed.options ?? []).map((option) => option.trim()).filter((option) => option !== '');
  if (question === '' || options.length < MIN_OPTIONS) return { ok: false, reason: 'missing_question' };
  if (isIdeaSignalled(context.ticket) && parsed.changes_what_gets_built !== true) return { ok: true, decision: { action: 'ready', fields: fieldsOf(context, parsed) } };
  if (parsed.to_kevin === false) return agentOpenPoint(context, { ...parsed, choice: cleanedIndex(parsed, options, parsed.choice) }, question, options);
  return kevinQuestion(context, { ...parsed, recommended: cleanedIndex(parsed, options, parsed.recommended) }, question, options);
}

/** A question for Kevin needs a recommendation; without one the submission is refused and Tess tries again. */
function kevinQuestion(context: DecisionContext, parsed: ParsedDecision, question: string, options: string[]): DecisionValidation {
  const ordered = orderWithRecommendation(options, parsed.recommended, parsed.recommended_reason);
  // Without a usable recommendation the submission is refused and Tess tries again: it never becomes an agent-decided point.
  if (ordered === undefined) return { ok: false, reason: 'missing_recommendation' };
  return { ok: true, decision: { action: 'blocked', fields: fieldsOf(context, parsed), question, options: ordered.options, provenance: false, toKevin: true, recommended: ordered.recommended } };
}

function undecided(context: DecisionContext, parsed: ParsedDecision, question: string, options: string[]): DecisionValidation {
  return { ok: true, decision: { action: 'blocked', fields: fieldsOf(context, parsed), question, options, provenance: false, toKevin: false } };
}

/** The agent decides an open point itself when it names an option and a reason; otherwise the ticket waits undecided. */
function agentOpenPoint(context: DecisionContext, parsed: ParsedDecision, question: string, options: string[]): DecisionValidation {
  const index = parsed.choice;
  const reason = parsed.choice_reason?.trim() ?? '';
  const chosen = index === undefined ? undefined : options[index];
  if (chosen !== undefined && reason !== '') {
    return { ok: true, decision: { action: 'ready', fields: fieldsOf(context, parsed), agentDecision: { question, option: chosen, reason } } };
  }
  return undecided(context, parsed, question, options);
}

/** Validates the model's raw submission for this ticket. Never throws. */
export function validateDecision(raw: unknown, context: DecisionContext): DecisionValidation {
  const parsed = SUBMIT_DECISION_SCHEMA.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'schema' };
  if (parsed.data.action === 'duplicate') return duplicateDecision(context, parsed.data);
  if (parsed.data.action === 'blocked') return blockedDecision(context, parsed.data);
  return { ok: true, decision: { action: 'ready', fields: fieldsOf(context, parsed.data) } };
}
