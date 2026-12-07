import type { WorkbenchTicket } from '../clients/workbench.js';

/**
 * BULLPEN-71: which Claude model a coordinator run uses. The ticket's `model_selection.implementation_model` when it
 * is a model name; otherwise Sonnet for complexity 1-3 and Opus for anything else (a higher or missing complexity).
 * Protected projects (Bullpen itself, Workbench, kegclaude) always run on Opus, whatever the ticket asks for.
 */
export const OPUS_MODEL = 'opus';
export const SONNET_MODEL = 'sonnet';
/** Highest Workbench complexity a ticket may have and still run on Sonnet. */
export const MAX_SONNET_COMPLEXITY = 3;

export type ModelReason = 'protected_project' | 'ticket_model' | 'complexity' | 'default';

export interface ModelChoice {
  model: string;
  reason: ModelReason;
}

/**
 * A `--model` value claude accepts: an alias (opus, sonnet, haiku) or a full id (claude-...). Anything else is
 * ignored, so a free-text note in model_selection never becomes a CLI argument.
 */
const MODEL_NAME = /^(?:opus|sonnet|haiku|claude-[a-z0-9.-]{1,60}(?:\[1m\])?)$/;

export function isModelName(value: string): boolean {
  return MODEL_NAME.test(value);
}

/** True for any Opus model (the alias or a full claude-opus-* id). */
export function isOpusModel(model: string): boolean {
  return model === OPUS_MODEL || model.startsWith('claude-opus-');
}

export function chooseModel(ticket: Pick<WorkbenchTicket, 'complexity' | 'implementationModel'>, protectedProject: boolean): ModelChoice {
  if (protectedProject) return { model: OPUS_MODEL, reason: 'protected_project' };
  const asked = ticket.implementationModel;
  if (asked !== undefined && isModelName(asked)) return { model: asked, reason: 'ticket_model' };
  const complexity = ticket.complexity;
  if (complexity !== undefined && complexity >= 1 && complexity <= MAX_SONNET_COMPLEXITY) return { model: SONNET_MODEL, reason: 'complexity' };
  return { model: OPUS_MODEL, reason: complexity === undefined ? 'default' : 'complexity' };
}
