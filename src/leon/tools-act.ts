import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { ACT_STAGE, undoButton } from '../act-undo.js';
import type { ActAction } from '../act-undo.js';
import { HOLD_TICKET_PATTERN, holdUntilText, placeHold, resolveHoldUntil } from '../holds.js';
import { appendEvent } from '../store/events.js';
import { activeHold } from '../store/holds.js';
import { isPushMuted, mutePushes } from '../store/push-mutes.js';
import { defineTool, LEON_ACTOR, requireManagedTicket, resolveProject } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

/**
 * act_and_tell (BULLPEN-127, only with BULLPEN_ACT_THEN_TELL=on): Leon does a reversible step he recommends and tells
 * Kevin in one line with an Undo button (src/act-undo.ts). Only steps with an inverse in code are here. Anything that
 * touches the security core, or that Kevin set himself, is refused so Leon asks as before.
 */

const MAX_REASON_LENGTH = 300;
/** Workbench labels that keep a ticket with Kevin (the same set Keg's start gate uses): Leon asks about these, never acts. */
export const ASK_FIRST_LABELS: readonly string[] = ['security', 'security-core', 'design-choice', 'decision', 'human', 'human-only', 'human-step'];

export const ACT_AND_TELL_SHAPE = {
  action: z.enum(['hold', 'mute_pushes']).describe('hold: stop a ticket being dispatched; mute_pushes: mute a project\'s outside-push alert'),
  ticket: z.string().regex(HOLD_TICKET_PATTERN).optional().describe('For hold: the Workbench ticket id'),
  project: z.string().min(1).optional().describe('For mute_pushes: the Bullpen project name'),
  reason: z.string().min(1).max(MAX_REASON_LENGTH).describe('Why, in a few plain words; it is the line Kevin reads'),
  until: z.string().optional().describe('For hold: local time HH:MM when it ends; omit to hold until released'),
};

type ActInput = z.output<z.ZodObject<typeof ACT_AND_TELL_SHAPE>>;

function refuse(deps: LeonToolDeps, action: ActAction, target: string, reason: string): string {
  appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', payload: { tool: 'act_and_tell', action, target, reason } });
  return `refused: ${reason}; ask Kevin with ask_kevin instead`;
}

async function holdStep(deps: LeonToolDeps, input: ActInput): Promise<{ target: string; line: string } | string> {
  if (input.ticket === undefined) return 'hold needs a ticket';
  const ticket = await requireManagedTicket(deps, input.ticket);
  const held = ticket.labels.map((label) => label.toLowerCase()).find((label) => ASK_FIRST_LABELS.includes(label));
  if (held !== undefined) return refuse(deps, 'hold', ticket.id, `${ticket.id} carries the label ${held}, which stays with Kevin`);
  const now = (deps.now ?? (() => new Date()))();
  // Replacing a hold could shorten or take over one Kevin or Leon already set.
  if (activeHold(deps.db, ticket.id, now) !== undefined) return refuse(deps, 'hold', ticket.id, `${ticket.id} is already on hold`);
  const until = input.until === undefined ? undefined : resolveHoldUntil(input.until, now, deps.tz);
  const placed = placeHold(deps.db, deps.redactor, { ticket: ticket.id, reason: input.reason, actor: LEON_ACTOR, until, now });
  return { target: ticket.id, line: `I put ${ticket.title} on hold ${holdUntilText(placed, deps.tz)}: ${input.reason}.` };
}

function muteStep(deps: LeonToolDeps, input: ActInput): { target: string; line: string } | string {
  if (input.project === undefined) return 'mute_pushes needs a project';
  const project = resolveProject(deps.projects, input.project);
  const now = (deps.now ?? (() => new Date()))();
  if (isPushMuted(deps.db, project.name)) return refuse(deps, 'mute_pushes', project.name, `${project.name} is already muted`);
  mutePushes(deps.db, project.name, LEON_ACTOR, now);
  return { target: project.name, line: `I muted the outside-push alert for ${project.name}: ${input.reason}. Pushes are still recorded, and a push to an instruction file still alerts.` };
}

export function buildActTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const act = defineTool(
    deps,
    'act_and_tell',
    'Do a reversible step you recommend, then tell Kevin in one line with an Undo button (works for 24 hours). Steps: hold a ticket, mute a project\'s outside-push alert. Refused for anything that stays with Kevin (security or decision labels, a ticket already on hold); then ask with ask_kevin. Never for anything irreversible, security-core, money or public.',
    ACT_AND_TELL_SHAPE,
    async (input) => {
      const done = input.action === 'hold' ? await holdStep(deps, input) : muteStep(deps, input);
      if (typeof done === 'string') return done;
      const eventId = appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'warn', payload: { stage: ACT_STAGE, action: input.action, target: done.target, reason: input.reason } });
      await deps.notify({ kind: 'job_report', text: done.line, buttons: [undoButton(eventId)] });
      return `done and Kevin told, with an Undo button for 24 hours: ${done.target}`;
    },
  );
  return [act];
}
