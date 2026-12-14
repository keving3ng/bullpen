import type { WorkbenchTicket } from '../clients/workbench.js';
import { isHaikuModel, isOpusModel, isSonnetModel, OPUS_MEDIUM } from '../models.js';
import type { Effort } from '../models.js';

/**
 * BULLPEN-71, BULLPEN-173: which Claude model a coordinator run uses. Opus 5.5 at medium effort, unless the ticket's
 * `model_selection.implementation_model` names an Opus or Haiku model. Sonnet is never used (Kevin, 2026-12-14): a
 * ticket asking for it runs on Opus and the `model_choice` event says `sonnet_refused`. Complexity no longer picks a
 * model. Protected projects (Bullpen itself, Workbench, kegclaude) always run on Opus, whatever the ticket asks for.
 */
export const OPUS_MODEL = OPUS_MEDIUM.model;
/** A coding run on Haiku (only when a ticket asks for it) thinks hard: the task is the same size as an Opus run's. */
const HAIKU_CODING_EFFORT: Effort = 'high';

export type ModelReason = 'protected_project' | 'ticket_model' | 'sonnet_refused' | 'default';

export interface ModelChoice {
  model: string;
  reason: ModelReason;
}

/**
 * A `--model` value claude accepts: an alias or a full id (claude-...). Anything else is ignored, so a free-text note
 * in model_selection never becomes a CLI argument.
 */
const MODEL_NAME = /^(?:opus|sonnet|haiku|claude-[a-z0-9.-]{1,60}(?:\[1m\])?)$/;

export function chooseModel(ticket: Pick<WorkbenchTicket, 'implementationModel'>, protectedProject: boolean): ModelChoice {
  if (protectedProject) return { model: OPUS_MODEL, reason: 'protected_project' };
  const asked = ticket.implementationModel;
  if (asked === undefined || !MODEL_NAME.test(asked)) return { model: OPUS_MODEL, reason: 'default' };
  if (isSonnetModel(asked)) return { model: OPUS_MODEL, reason: 'sonnet_refused' };
  if (isOpusModel(asked) || isHaikuModel(asked)) return { model: asked, reason: 'ticket_model' };
  return { model: OPUS_MODEL, reason: 'default' };
}

/** The `--effort` a coordinator run on `model` gets: medium on Opus, high on Haiku. */
export function coordinatorEffort(model: string): Effort {
  return isHaikuModel(model) ? HAIKU_CODING_EFFORT : OPUS_MEDIUM.effort;
}
