import type { WorkbenchTicket } from '../clients/workbench.js';
import { isHaikuModel, isOpusModel, isSonnetModel, OPUS_MEDIUM } from '../models.js';
import type { Effort } from '../models.js';

/**
 * BULLPEN-71, BULLPEN-173: which Claude model a coordinator run uses. Opus 5.5 at medium effort, unless the ticket's
 * `model_selection.implementation_model` names an Opus or Haiku model. Sonnet is never used (Kevin, 2026-12-14): a
 * ticket asking for it runs on Opus and the `model_choice` event says `sonnet_refused`. Complexity no longer picks a
 * model. Protected projects (Bullpen itself, Workbench, kegclaude) always run on Opus, whatever the ticket asks for.
 *
 * BULLPEN-307: visual work (UI, layout, styling, rendered output, images) always runs on the frontier model (Opus):
 * Kevin finds the cheaper tiers' visual work too poor. A ticket is visual by `isVisualTicket`; a ticket that asks for
 * Haiku but gives too little to tell (no description and no acceptance, or unreadable labels) is unclear and runs on
 * Opus too. A Haiku run that edits a visual file partway is stopped and rerun on Opus (supervisor, `visual_midrun`).
 */
export const OPUS_MODEL = OPUS_MEDIUM.model;
/** A coding run on Haiku (only when a ticket asks for it) thinks hard: the task is the same size as an Opus run's. */
const HAIKU_CODING_EFFORT: Effort = 'high';

export type ModelReason = 'protected_project' | 'visual' | 'unclear' | 'ticket_model' | 'sonnet_refused' | 'default';

/** BULLPEN-307: labels that mark a ticket as visual work (compared lower-case). */
const VISUAL_LABELS: ReadonlySet<string> = new Set(['visual', 'ui', 'ux', 'design', 'frontend', 'css', 'styling', 'style', 'layout']);
/**
 * BULLPEN-307: file types whose change is visual: components and templates (.tsx, .jsx, .vue, .svelte, .html and
 * template engines), stylesheets, and images. A path or file name ending in one is a visual file.
 */
const VISUAL_EXTENSIONS = ['tsx', 'jsx', 'vue', 'svelte', 'astro', 'html', 'htm', 'hbs', 'handlebars', 'ejs', 'njk', 'liquid', 'mustache', 'css', 'scss', 'sass', 'less', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico'];
const VISUAL_PATH = new RegExp(`\\.(?:${VISUAL_EXTENSIONS.join('|')})$`, 'i');
/** A file name with a visual extension inside free text (a word character before the dot, none after the extension). */
const VISUAL_FILE_IN_TEXT = new RegExp(`\\w\\.(?:${VISUAL_EXTENSIONS.join('|')})(?![\\w-])`, 'i');

/** BULLPEN-307: whether a changed file is visual (by its extension). */
export function isVisualPath(path: string): boolean {
  return VISUAL_PATH.test(path.trim());
}

/** BULLPEN-307: a ticket is visual when a label says so or its title, description or acceptance names a visual file. */
export function isVisualTicket(ticket: Pick<WorkbenchTicket, 'labels' | 'title' | 'description' | 'acceptance'>): boolean {
  if (ticket.labels.some((label) => VISUAL_LABELS.has(label.trim().toLowerCase()))) return true;
  return [ticket.title, ticket.description, ticket.acceptance].some((text) => VISUAL_FILE_IN_TEXT.test(text));
}

/** BULLPEN-307: too little to tell whether the work is visual, so a cheaper model is not trusted with it. */
function isUnclearTicket(ticket: Pick<WorkbenchTicket, 'labelsUnreadable' | 'description' | 'acceptance'>): boolean {
  return ticket.labelsUnreadable === true || (ticket.description.trim() === '' && ticket.acceptance.trim() === '');
}

export type ModelTicket = Pick<WorkbenchTicket, 'implementationModel' | 'labels' | 'labelsUnreadable' | 'title' | 'description' | 'acceptance'>;

export interface ModelChoice {
  model: string;
  reason: ModelReason;
}

/**
 * A `--model` value claude accepts: an alias or a full id (claude-...). Anything else is ignored, so a free-text note
 * in model_selection never becomes a CLI argument.
 */
const MODEL_NAME = /^(?:opus|sonnet|haiku|claude-[a-z0-9.-]{1,60}(?:\[1m\])?)$/;

export function chooseModel(ticket: ModelTicket, protectedProject: boolean): ModelChoice {
  if (protectedProject) return { model: OPUS_MODEL, reason: 'protected_project' };
  const asked = ticket.implementationModel;
  const named = asked !== undefined && MODEL_NAME.test(asked) ? asked : undefined;
  // BULLPEN-307: whatever the ticket asks for; an Opus id it names (say the 1M-context one) is still the frontier model.
  if (isVisualTicket(ticket)) return { model: named !== undefined && isOpusModel(named) ? named : OPUS_MODEL, reason: 'visual' };
  if (named === undefined) return { model: OPUS_MODEL, reason: 'default' };
  if (isSonnetModel(named)) return { model: OPUS_MODEL, reason: 'sonnet_refused' };
  if (isOpusModel(named)) return { model: named, reason: 'ticket_model' };
  if (isHaikuModel(named)) return isUnclearTicket(ticket) ? { model: OPUS_MODEL, reason: 'unclear' } : { model: named, reason: 'ticket_model' };
  return { model: OPUS_MODEL, reason: 'default' };
}

/** The `--effort` a coordinator run on `model` gets: medium on Opus, high on Haiku. */
export function coordinatorEffort(model: string): Effort {
  return isHaikuModel(model) ? HAIKU_CODING_EFFORT : OPUS_MEDIUM.effort;
}

/**
 * BULLPEN-307: told to a run on a cheaper model. Bullpen stops the run when it edits a visual file and reruns it on
 * Opus; a visual change made another way is the run's to refuse.
 */
export const CHEAPER_MODEL_VISUAL_NOTE =
  '\n## Visual changes need the frontier model\nThis run is on a cheaper model, which must not make visual changes (UI components, layout, styling, templates, rendered output, images: ' +
  `${VISUAL_EXTENSIONS.map((ext) => `.${ext}`).join(', ')} files). If the ticket turns out to need one, do not make it: write a "blocked" result whose blocker_reason starts "This needs a visual change", and Bullpen reruns the ticket on the frontier model. Editing such a file stops this run and reruns it on the frontier model.\n`;
