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

export type ModelReason = 'protected_project' | 'visual_work' | 'ticket_model' | 'sonnet_refused' | 'default';

export interface ModelChoice {
  model: string;
  reason: ModelReason;
}

/**
 * A `--model` value claude accepts: an alias or a full id (claude-...). Anything else is ignored, so a free-text note
 * in model_selection never becomes a CLI argument.
 */
const MODEL_NAME = /^(?:opus|sonnet|haiku|claude-[a-z0-9.-]{1,60}(?:\[1m\])?)$/;

/** BULLPEN-307: a visual label, or UI, style or image wording or file types in the ticket, marks it as visual work. */
const VISUAL_LABEL = 'visual';
const VISUAL_WORDS = /\b(ui|uis|ux|css|scss|style|styles|styling|stylesheet|layout|responsive|visual|icon|icons|screenshot|screenshots|svg|theme|font|colou?rs?|button|buttons|tailwind)\b|\.(tsx|jsx|vue|svelte|css|scss|html|svg|png|jpe?g|gif|webp)\b/i;

export function isVisualTicket(ticket: Pick<WorkbenchTicket, 'labels' | 'title' | 'description' | 'acceptance'>): boolean {
  if (ticket.labels.some((label) => label.trim().toLowerCase() === VISUAL_LABEL)) return true;
  return VISUAL_WORDS.test(`${ticket.title}\n${ticket.description}\n${ticket.acceptance}`);
}

export function chooseModel(ticket: Pick<WorkbenchTicket, 'implementationModel' | 'labels' | 'title' | 'description' | 'acceptance'>, protectedProject: boolean): ModelChoice {
  if (protectedProject) return { model: OPUS_MODEL, reason: 'protected_project' };
  if (isVisualTicket(ticket)) return { model: OPUS_MODEL, reason: 'visual_work' };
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
