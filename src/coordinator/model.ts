import type { WorkbenchTicket } from '../clients/workbench.js';
import { MIN_COMPLEXITY } from '../triage/complexity.js';
import { isHaikuModel, isKnownModel, isOpusModel, isSonnetModel, OPUS_MEDIUM, SONNET_MEDIUM } from '../models.js';
import type { Effort } from '../models.js';

export const OPUS_MODEL = OPUS_MEDIUM.model;
const HAIKU_CODING_EFFORT: Effort = 'high';

export type ModelReason = 'protected_project' | 'visual' | 'unclear' | 'ticket_model' | 'well_scoped' | 'sonnet_limit' | 'earlier_retry' | 'default';
const WELL_SCOPED_MAX_COMPLEXITY = 3;

const VISUAL_LABELS: ReadonlySet<string> = new Set(['visual', 'ui', 'ux', 'design', 'frontend', 'css', 'styling', 'style', 'layout', 'user-interface']);
const VISUAL_WORDS = /(?<![\w.])(?:restyle|header|footer|menu|form|popup|banner|logo|align|widget|css|stylesheet|frontend|style|ui|ux|user[ -]interface|button|layout|colou?r|page|chart|dashboard|dark[ -]?mode|light[ -]?mode|mobile|screen|screenshot|icon|font|spacing|styling|theme|modal|tooltip|sidebar|image|animation|padding)s?\b/i;
const VISUAL_EXTENSIONS = ['tsx', 'jsx', 'vue', 'svelte', 'astro', 'html', 'htm', 'hbs', 'handlebars', 'ejs', 'njk', 'liquid', 'mustache', 'css', 'scss', 'sass', 'less', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico'];
const VISUAL_PATH = new RegExp(`\\.(?:${VISUAL_EXTENSIONS.join('|')})$`, 'i');
const VISUAL_FILE_IN_TEXT = new RegExp(`\\w\\.(?:${VISUAL_EXTENSIONS.join('|')})(?![\\w-])`, 'i');

export function isVisualPath(path: string): boolean {
  return VISUAL_PATH.test(path.trim());
}

export function isVisualTicket(ticket: Pick<WorkbenchTicket, 'labels' | 'title' | 'description' | 'acceptance'>): boolean {
  if (ticket.labels.some((label) => VISUAL_LABELS.has(label.trim().toLowerCase()))) return true;
  return [ticket.title, ticket.description, ticket.acceptance].some((text) => VISUAL_FILE_IN_TEXT.test(text) || VISUAL_WORDS.test(text));
}

function isUnclearTicket(ticket: Pick<WorkbenchTicket, 'labelsUnreadable' | 'description' | 'acceptance'>): boolean {
  return ticket.labelsUnreadable === true || (ticket.description.trim() === '' && ticket.acceptance.trim() === '');
}

export type ModelTicket = Pick<WorkbenchTicket, 'complexity' | 'implementationModel' | 'labels' | 'labelsUnreadable' | 'title' | 'description' | 'acceptance'>;

export interface ModelChoice {
  model: string;
  reason: ModelReason;
}

function isWellScoped(ticket: ModelTicket): boolean {
  return ticket.complexity !== undefined && ticket.complexity >= MIN_COMPLEXITY && ticket.complexity <= WELL_SCOPED_MAX_COMPLEXITY && !isUnclearTicket(ticket);
}

export function chooseModel(ticket: ModelTicket, protectedProject: boolean, sonnetNearLimit = false): ModelChoice {
  const choice = preferredModel(ticket, protectedProject);
  return sonnetNearLimit && isSonnetModel(choice.model) ? { model: OPUS_MODEL, reason: 'sonnet_limit' } : choice;
}

function preferredModel(ticket: ModelTicket, protectedProject: boolean): ModelChoice {
  if (protectedProject) return { model: OPUS_MODEL, reason: 'protected_project' };
  const asked = ticket.implementationModel;
  const named = asked !== undefined && isKnownModel(asked) ? asked : undefined;
  if (isVisualTicket(ticket)) return { model: named !== undefined && isOpusModel(named) ? named : OPUS_MODEL, reason: 'visual' };
  if (named === undefined) return isWellScoped(ticket) ? { model: SONNET_MEDIUM.model, reason: 'well_scoped' } : { model: OPUS_MODEL, reason: 'default' };
  if (isOpusModel(named)) return { model: named, reason: 'ticket_model' };
  if (isHaikuModel(named) || isSonnetModel(named)) return isUnclearTicket(ticket) ? { model: OPUS_MODEL, reason: 'unclear' } : { model: named, reason: 'ticket_model' };
  return { model: OPUS_MODEL, reason: 'default' };
}

export function coordinatorEffort(model: string): Effort {
  return isHaikuModel(model) ? HAIKU_CODING_EFFORT : OPUS_MEDIUM.effort;
}

export const CHEAPER_MODEL_VISUAL_NOTE =
  '\n## Visual changes need the frontier model\nThis run is on a cheaper model, which must not make visual changes (UI components, layout, styling, templates, rendered output, images: ' +
  `${VISUAL_EXTENSIONS.map((ext) => `.${ext}`).join(', ')} files). If the ticket turns out to need one, do not make it: write a "blocked" result whose blocker_reason starts "This needs a visual change", and Bullpen reruns the ticket on the frontier model. Editing such a file stops this run and reruns it on the frontier model.\n`;
