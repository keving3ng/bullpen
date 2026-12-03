import { z } from 'zod';
import type { WorkbenchTaskDetail } from '../clients/workbench.js';

/**
 * Tess's decision for one backlog ticket. The model submits it through submit_decision; it is untrusted.
 * Code validates it here against Workbench's own state and only a valid decision is applied (apply.ts).
 *
 * Priority: Workbench stores a priority on every ticket (create defaults it to P2 and validation requires
 * 0-3), so there is never an unset priority and triage never changes one. A submitted priority is checked
 * for shape and otherwise ignored. Work type: Workbench defaults it to `planned` and rejects anything else,
 * so the "set only when missing" rule below only acts on a malformed record.
 */

export const TRIAGE_ACTIONS = ['ready', 'duplicate', 'blocked'] as const;
export const TRIAGE_WORK_TYPES = ['planned', 'experimental', 'research', 'proposal'] as const;
export const MAX_ACCEPTANCE_CHARS = 4000;
export const MAX_QUESTION_CHARS = 300;
export const MAX_OPTION_CHARS = 40;
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 4;
const MAX_TICKET_ID_CHARS = 100;
const MAX_DEPENDENCIES = 20;
const MAX_MODEL_SELECTION_CHARS = 500;
const MIN_PRIORITY = 0;
const MAX_PRIORITY = 3;

export type TriageAction = (typeof TRIAGE_ACTIONS)[number];
export type TriageWorkType = (typeof TRIAGE_WORK_TYPES)[number];

export const SUBMIT_DECISION_SHAPE = {
  action: z.enum(TRIAGE_ACTIONS).describe('ready: first pass done; duplicate: an exact duplicate of another open ticket; blocked: only a real question that only Kevin can answer'),
  duplicate_of: z.string().min(1).max(MAX_TICKET_ID_CHARS).optional().describe('Required for duplicate: the id of the open ticket this one duplicates'),
  acceptance: z.string().max(MAX_ACCEPTANCE_CHARS).optional().describe('Acceptance criteria; used only when the ticket has none'),
  priority: z.number().int().min(MIN_PRIORITY).max(MAX_PRIORITY).optional().describe('0-3; Bullpen never changes a priority already set'),
  work_type: z.enum(TRIAGE_WORK_TYPES).optional(),
  depends_on: z.array(z.string().min(1).max(MAX_TICKET_ID_CHARS)).max(MAX_DEPENDENCIES).optional().describe('Ids of open tickets in this project that must be done first'),
  question: z.string().max(MAX_QUESTION_CHARS).optional().describe('Required for blocked: one short question for Kevin'),
  options: z.array(z.string().min(1).max(MAX_OPTION_CHARS)).min(MIN_OPTIONS).max(MAX_OPTIONS).optional().describe('Required for blocked: 2-4 short answer labels'),
  model_selection: z.string().max(MAX_MODEL_SELECTION_CHARS).optional().describe('Optional note on which model should work this; not acted on yet'),
};
const SUBMIT_DECISION_SCHEMA = z.object(SUBMIT_DECISION_SHAPE);

/** Ticket fields a ready or blocked decision may fill in. Undefined or empty means "leave as is". */
export interface DecisionFields {
  acceptance: string | undefined;
  workType: TriageWorkType | undefined;
  /** New dependency ids only (upper case), never ones the ticket already has. */
  addDependsOn: string[];
}

export type TriageDecision =
  | { action: 'ready'; fields: DecisionFields }
  | { action: 'blocked'; fields: DecisionFields; question: string; options: string[] }
  | { action: 'duplicate'; duplicateOf: string };

/** Category names only: no model text is kept for a rejected decision. */
export type InvalidDecisionReason = 'schema' | 'duplicate_target' | 'missing_question';

export type DecisionValidation = { ok: true; decision: TriageDecision } | { ok: false; reason: InvalidDecisionReason };

export interface DecisionContext {
  ticket: WorkbenchTaskDetail;
  /** Upper-case ids of the project's open tickets (not done, not cancelled, not cancelled earlier in this run). */
  openTicketIds: ReadonlySet<string>;
}

type ParsedDecision = z.output<typeof SUBMIT_DECISION_SCHEMA>;

function isWorkType(value: string): value is TriageWorkType {
  return (TRIAGE_WORK_TYPES as readonly string[]).includes(value);
}

/** An open ticket of the same project, never the ticket itself. */
function isOtherOpenTicket(context: DecisionContext, id: string): boolean {
  return id !== context.ticket.id.toUpperCase() && context.openTicketIds.has(id);
}

function acceptanceToAdd(context: DecisionContext, parsed: ParsedDecision): string | undefined {
  if (context.ticket.acceptance.trim() !== '') return undefined;
  const acceptance = parsed.acceptance?.trim() ?? '';
  return acceptance === '' ? undefined : acceptance;
}

function workTypeToSet(context: DecisionContext, parsed: ParsedDecision): TriageWorkType | undefined {
  if (isWorkType(context.ticket.workType)) return undefined;
  return parsed.work_type;
}

/** Unknown, closed, other-project, self and already-present ids are dropped. */
function dependenciesToAdd(context: DecisionContext, parsed: ParsedDecision): string[] {
  const existing = new Set(context.ticket.dependsOn);
  const requested = (parsed.depends_on ?? []).map((id) => id.trim().toUpperCase());
  return [...new Set(requested)].filter((id) => isOtherOpenTicket(context, id) && !existing.has(id));
}

function fieldsOf(context: DecisionContext, parsed: ParsedDecision): DecisionFields {
  return {
    acceptance: acceptanceToAdd(context, parsed),
    workType: workTypeToSet(context, parsed),
    addDependsOn: dependenciesToAdd(context, parsed),
  };
}

function duplicateDecision(context: DecisionContext, parsed: ParsedDecision): DecisionValidation {
  const target = parsed.duplicate_of?.trim().toUpperCase() ?? '';
  if (!isOtherOpenTicket(context, target)) return { ok: false, reason: 'duplicate_target' };
  return { ok: true, decision: { action: 'duplicate', duplicateOf: target } };
}

function blockedDecision(context: DecisionContext, parsed: ParsedDecision): DecisionValidation {
  const question = parsed.question?.trim() ?? '';
  const options = (parsed.options ?? []).map((option) => option.trim()).filter((option) => option !== '');
  if (question === '' || options.length < MIN_OPTIONS) return { ok: false, reason: 'missing_question' };
  return { ok: true, decision: { action: 'blocked', fields: fieldsOf(context, parsed), question, options } };
}

/** Validates the model's raw submission for this ticket. Never throws. */
export function validateDecision(raw: unknown, context: DecisionContext): DecisionValidation {
  const parsed = SUBMIT_DECISION_SCHEMA.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'schema' };
  if (parsed.data.action === 'duplicate') return duplicateDecision(context, parsed.data);
  if (parsed.data.action === 'blocked') return blockedDecision(context, parsed.data);
  return { ok: true, decision: { action: 'ready', fields: fieldsOf(context, parsed.data) } };
}
