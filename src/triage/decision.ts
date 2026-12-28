import { z } from 'zod';
import { KEVIN_QUESTION_KINDS } from '../blockers/format.js';
import type { WorkbenchTaskDetail } from '../clients/workbench.js';
import type { AuthCutover } from '../creator-auth.js';
import { hasExternalProvenance } from './provenance.js';
import { orderWithRecommendation } from './recommendation.js';
import type { Recommendation } from './recommendation.js';
import { MAX_COMPLEXITY, MIN_COMPLEXITY } from './complexity.js';

export const TRIAGE_ACTIONS = ['ready', 'duplicate', 'blocked'] as const;
export const TRIAGE_WORK_TYPES = ['planned', 'experimental', 'research', 'proposal'] as const;
export const MAX_ACCEPTANCE_CHARS = 4000;
export const MAX_QUESTION_CHARS = 300;
export const MAX_OPTION_CHARS = 40;
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 4;
export const MAX_READING_ENTRIES = 8;
export const MAX_READING_ENTRY_CHARS = 120;
const MAX_TICKET_ID_CHARS = 100;
export const MAX_FOLLOW_UP_CHARS = 300;
const MAX_FOLLOW_UPS = 10;
export const FOLLOW_UP_NEEDS = ['kevin_data', 'kevin_device', 'keys', 'other_repo'] as const;
const MAX_DEPENDENCIES = 20;
const MAX_MODEL_SELECTION_CHARS = 500;
const MIN_PRIORITY = 0;
const MAX_PRIORITY = 3;

export type TriageAction = (typeof TRIAGE_ACTIONS)[number];
export type TriageWorkType = (typeof TRIAGE_WORK_TYPES)[number];

const TRIAGE_QUESTION_KINDS = [...KEVIN_QUESTION_KINDS, 'product_direction'] as const;
type TriageQuestionKind = (typeof TRIAGE_QUESTION_KINDS)[number];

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
  to_kevin: z.boolean().optional().describe('For blocked: true only for money or player data; logins, access or approval rules; deleting data; publishing something public for the first time; a hands-on step only Kevin can do; product direction. Retry, cancel, close and release timing are never his. False: you decide it (choice and choice_reason); if you cannot choose, leave choice out. Missing counts as true.'),
  choice: z.number().int().min(0).max(MAX_OPTIONS - 1).optional().describe('For blocked with to_kevin false: the 0-based index of the option you chose'),
  choice_reason: z.string().max(MAX_QUESTION_CHARS).optional().describe('For blocked with to_kevin false: why you chose it, one or two sentences'),
  recommended: z.number().int().min(0).max(MAX_OPTIONS - 1).optional().describe('For blocked sent to Kevin (to_kevin true or missing): the 0-based index of the option you recommend. Required there: a question without it is not sent.'),
  recommended_reason: z.string().max(MAX_QUESTION_CHARS).optional().describe('For blocked sent to Kevin: one line saying why you recommend that option'),
  question_kind: z.enum(TRIAGE_QUESTION_KINDS).optional().describe('For blocked sent to Kevin: what the question is about. product_direction only when nothing but taste or direction is at stake, because it alone takes your recommendation if he does not answer in 3 days. Money or player data, access, deletion, publication and hands-on steps each have their own kind. Missing counts as hands_on.'),
  proceeding_options: z.array(z.number().int().min(0).max(MAX_OPTIONS - 1)).max(MAX_OPTIONS).optional().describe('For blocked sent to Kevin: the 0-based indexes of the options under which the work goes ahead. Choosing any other option puts the ticket on his hold, so leave out every answer that means no, wait or stop.'),
  start_here: z.array(z.string().max(MAX_READING_ENTRY_CHARS)).max(MAX_READING_ENTRIES).optional().describe('Only when asked: files and docs the coordinator should read first'),
  skip: z.array(z.string().max(MAX_READING_ENTRY_CHARS)).max(MAX_READING_ENTRIES).optional().describe('Only when asked: generated files, large fixtures and unrelated areas the coordinator need not read'),
  unverifiable_acceptance: z.array(z.object({ item: z.string().min(1).max(MAX_FOLLOW_UP_CHARS), needs: z.enum(FOLLOW_UP_NEEDS) })).max(MAX_FOLLOW_UPS).optional()
    .describe('Acceptance items a coding agent cannot verify itself, each quoted, with what checking it needs; they are noted as follow-up and stay part of the acceptance'),
  model_selection: z.string().max(MAX_MODEL_SELECTION_CHARS).optional().describe('Optional note on which model should work this; not acted on yet'),
};
const SUBMIT_DECISION_SCHEMA = z.object(SUBMIT_DECISION_SHAPE);

export interface DecisionFields {
  acceptance: string | undefined;
  workType: TriageWorkType | undefined;
  addDependsOn: string[];
  complexity?: number;
  readingList?: ReadingList | undefined;
  followUps?: FollowUp[];
  commentFollowUps?: FollowUp[];
}

export interface FollowUp {
  item: string;
  needs: (typeof FOLLOW_UP_NEEDS)[number];
}

export interface ReadingList {
  startHere: string[];
  skip: string[];
}

export interface AgentDecision {
  question: string;
  option: string;
  reason: string;
}

export const UNDECIDED_LABEL = 'triage-undecided';
export const UNDECIDED_ACTION = 'Tess decides when the ticket text changes; the weekly check lists it';

export type TriageDecision =
  | { action: 'ready'; fields: DecisionFields; agentDecision?: AgentDecision }
  | { action: 'blocked'; fields: DecisionFields; question: string; options: string[]; provenance: boolean; toKevin?: boolean; heldBack?: AgentDecision; recommended?: Recommendation; kind?: TriageQuestionKind; proceeds?: string[] }
  | { action: 'duplicate'; duplicateOf: string };

export type InvalidDecisionReason = 'schema' | 'duplicate_target' | 'missing_question' | 'missing_recommendation';

export type DecisionValidation = { ok: true; decision: TriageDecision } | { ok: false; reason: InvalidDecisionReason };

export interface DecisionContext {
  ticket: WorkbenchTaskDetail;
  openTickets: ReadonlyMap<string, WorkbenchTaskDetail>;
  cutover: AuthCutover;
  readingList?: boolean;
}

type ParsedDecision = z.output<typeof SUBMIT_DECISION_SCHEMA>;

function isWorkType(value: string): value is TriageWorkType {
  return (TRIAGE_WORK_TYPES as readonly string[]).includes(value);
}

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
const DEFAULT_WORK_TYPE = 'planned';

function isIdeaSignalled(ticket: WorkbenchTaskDetail): boolean {
  if (ticket.workType === 'proposal') return true;
  if (ticket.labels.some((label) => IDEA_WORDS.includes(label.trim().toLowerCase()))) return true;
  return IDEA_TITLE.test(ticket.title);
}

const INTENT_WORK_TYPES: readonly TriageWorkType[] = ['experimental', 'research'];

function workTypeToSet(context: DecisionContext, parsed: ParsedDecision): TriageWorkType | undefined {
  const current = context.ticket.workType;
  if (isIdeaSignalled(context.ticket)) return current === '' || current === DEFAULT_WORK_TYPE || !isWorkType(current) ? 'proposal' : undefined;
  if (!isWorkType(current)) return parsed.work_type;
  const intent = parsed.work_type;
  if (current !== DEFAULT_WORK_TYPE || intent === undefined || !INTENT_WORK_TYPES.includes(intent)) return undefined;
  return hasExternalProvenance(context.ticket, context.cutover) ? undefined : intent;
}

function dependenciesToAdd(context: DecisionContext, parsed: ParsedDecision): string[] {
  const existing = new Set(context.ticket.dependsOn);
  const requested = (parsed.depends_on ?? []).map((id) => id.trim().toUpperCase());
  return [...new Set(requested)].filter((id) => trustedOtherTicket(context, id) !== undefined && !existing.has(id));
}

function entries(list: readonly string[] | undefined): string[] {
  return [...new Set((list ?? []).map((entry) => entry.trim()).filter((entry) => entry !== ''))];
}

function readingListOf(context: DecisionContext, parsed: ParsedDecision): ReadingList | undefined {
  if (context.readingList !== true) return undefined;
  const list = { startHere: entries(parsed.start_here), skip: entries(parsed.skip) };
  return list.startHere.length === 0 && list.skip.length === 0 ? undefined : list;
}

function followUpsOf(context: DecisionContext, parsed: ParsedDecision, added: string | undefined): FollowUp[] {
  if (context.ticket.acceptance.trim() === '' && added === undefined) return [];
  return (parsed.unverifiable_acceptance ?? []).filter((followUp) => followUp.item.trim() !== '');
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
  const followUps = followUpsOf(context, parsed, fields.acceptance);
  if (followUps.length > 0) fields.followUps = followUps;
  return fields;
}

function duplicateDecision(context: DecisionContext, parsed: ParsedDecision): DecisionValidation {
  const target = parsed.duplicate_of?.trim().toUpperCase() ?? '';
  const original = trustedOtherTicket(context, target);
  if (original === undefined || original.createdAt >= context.ticket.createdAt) return { ok: false, reason: 'duplicate_target' };
  return { ok: true, decision: { action: 'duplicate', duplicateOf: target } };
}

function cleanedIndex(parsed: ParsedDecision, options: readonly string[], index: number | undefined): number | undefined {
  const picked = index === undefined ? undefined : parsed.options?.[index]?.trim();
  return picked === undefined || picked === '' ? undefined : options.indexOf(picked);
}

function blockedDecision(context: DecisionContext, parsed: ParsedDecision): DecisionValidation {
  const question = parsed.question?.trim() ?? '';
  const options = (parsed.options ?? []).map((option) => option.trim()).filter((option) => option !== '');
  if (isIdeaSignalled(context.ticket) && parsed.changes_what_gets_built !== true) return { ok: true, decision: { action: 'ready', fields: fieldsOf(context, parsed) } };
  if (question === '' || options.length < MIN_OPTIONS) return { ok: false, reason: 'missing_question' };
  if (parsed.to_kevin === false) return agentOpenPoint(context, { ...parsed, choice: cleanedIndex(parsed, options, parsed.choice) }, question, options);
  return kevinQuestion(context, { ...parsed, recommended: cleanedIndex(parsed, options, parsed.recommended) }, question, options);
}

function kevinQuestion(context: DecisionContext, parsed: ParsedDecision, question: string, options: string[]): DecisionValidation {
  const ordered = orderWithRecommendation(options, parsed.recommended, parsed.recommended_reason);
  if (ordered === undefined) return { ok: false, reason: 'missing_recommendation' };
  const proceeds = (parsed.proceeding_options ?? []).map((index) => parsed.options?.[index]?.trim() ?? '').filter((option) => option !== '');
  const kind = parsed.question_kind ?? 'hands_on';
  return { ok: true, decision: { action: 'blocked', fields: fieldsOf(context, parsed), question, options: ordered.options, provenance: false, toKevin: true, recommended: ordered.recommended, kind, proceeds } };
}

function undecided(context: DecisionContext, parsed: ParsedDecision, question: string, options: string[]): DecisionValidation {
  return { ok: true, decision: { action: 'blocked', fields: fieldsOf(context, parsed), question, options, provenance: false, toKevin: false } };
}

function agentOpenPoint(context: DecisionContext, parsed: ParsedDecision, question: string, options: string[]): DecisionValidation {
  const index = parsed.choice;
  const reason = parsed.choice_reason?.trim() ?? '';
  const chosen = index === undefined ? undefined : options[index];
  if (chosen !== undefined && reason !== '') {
    return { ok: true, decision: { action: 'ready', fields: fieldsOf(context, parsed), agentDecision: { question, option: chosen, reason } } };
  }
  return undecided(context, parsed, question, options);
}

export function validateDecision(raw: unknown, context: DecisionContext): DecisionValidation {
  const parsed = SUBMIT_DECISION_SCHEMA.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'schema' };
  if (parsed.data.action === 'duplicate') return duplicateDecision(context, parsed.data);
  if (parsed.data.action === 'blocked') return blockedDecision(context, parsed.data);
  return { ok: true, decision: { action: 'ready', fields: fieldsOf(context, parsed.data) } };
}
