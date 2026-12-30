import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { ACT_STAGE, listedUndoButton, recentActs, undoButton } from '../act-undo.js';
import type { ActAction } from '../act-undo.js';
import { currentHoldId, HOLD_TICKET_PATTERN, holdUntilText, placeHold, resolveHoldUntil } from '../holds.js';
import { ASK_FIRST_LABELS } from '../ask-first-labels.js';
import { appendEvent } from '../store/events.js';
import { activeHold } from '../store/holds.js';
import { isClearHold } from './kevin-words.js';
import { holdRequest, refuseOutsideKevinTurn, refuseUnsaidWord, refuseVoice } from './tools-holds.js';
import { defineTool, LEON_ACTOR, requireManagedTicket } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

const MAX_REASON_LENGTH = 300;
const MAX_LISTED_STEPS = 10;
const MAX_LISTED_LINE_CHARS = 300;

export const ACT_AND_TELL_SHAPE = {
  action: z.enum(['hold']).describe('hold: stop a ticket being dispatched'),
  ticket: z.string().regex(HOLD_TICKET_PATTERN).optional().describe('The Workbench ticket id'),
  reason: z.string().min(1).max(MAX_REASON_LENGTH).describe('Why, in a few plain words; it is the line Kevin reads'),
  until: z.string().optional().describe('For hold: local time HH:MM when it ends; omit to hold until released'),
};

type ActInput = z.output<z.ZodObject<typeof ACT_AND_TELL_SHAPE>>;

function refuse(deps: LeonToolDeps, action: ActAction, target: string, reason: string): string {
  appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', payload: { tool: 'act_and_tell', action, target, reason } });
  return `refused: ${reason}; ask Kevin with ask_kevin instead`;
}

async function holdStep(deps: LeonToolDeps, input: ActInput): Promise<{ target: string; holdId: number | undefined; line: string } | string> {
  if (input.ticket === undefined) return 'hold needs a ticket';
  const gate = refuseOutsideKevinTurn(deps, 'hold_ticket', input.ticket) ?? refuseVoice(deps, 'hold_ticket', input.ticket);
  if (gate !== undefined) return gate;
  const ticket = await requireManagedTicket(deps, input.ticket);
  const held = ticket.labels.map((label) => label.toLowerCase()).find((label) => ASK_FIRST_LABELS.includes(label));
  if (held !== undefined) return refuse(deps, 'hold', ticket.id, `${ticket.id} carries the label ${held}, which stays with Kevin`);
  const now = (deps.now ?? (() => new Date()))();
  if (activeHold(deps.db, ticket.id, now) !== undefined) return refuse(deps, 'hold', ticket.id, `${ticket.id} is already on hold`);
  const unsaid = await refuseUnsaidWord(deps, holdRequest(ticket.id, { reason: input.reason, until: input.until }), isClearHold);
  if (unsaid !== undefined) return unsaid;
  const until = input.until === undefined ? undefined : resolveHoldUntil(input.until, now, deps.tz);
  const placed = placeHold(deps.db, deps.redactor, { ticket: ticket.id, reason: input.reason, actor: LEON_ACTOR, until, now });
  return { target: ticket.id, holdId: currentHoldId(deps.db, ticket.id), line: `I put ${ticket.title} on hold ${holdUntilText(placed, deps.tz)}: ${input.reason}.` };
}

async function sendRecentSteps(deps: LeonToolDeps): Promise<string> {
  const now = (deps.now ?? (() => new Date()))();
  const acts = recentActs(deps.db, now);
  if (acts.length === 0) return 'no act-and-tell step in the last 24 hours; nothing was sent';
  const shown = acts.slice(-MAX_LISTED_STEPS);
  const lines = shown.map((act, index) => `${index + 1}. ${act.line.slice(0, MAX_LISTED_LINE_CHARS)}${act.undone ? ' (already undone)' : ''}`);
  const older = acts.length - shown.length;
  const text = ['What I did in the last 24 hours:', ...lines, ...(older === 0 ? [] : [`Plus ${older} older, not listed.`])].join('\n');
  const buttons = shown.flatMap((act, index) => (act.undone ? [] : [listedUndoButton(act.eventId, index + 1)]));
  await deps.notify({ kind: 'command_reply', message: 'leon.act_list', text, buttons });
  return `sent Kevin one message listing ${shown.length} steps with their Undo buttons; do not repeat the list`;
}

export function buildActTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const act = defineTool(
    deps,
    'act_and_tell',
    { ownerWord: 'hold' },
    'Do a reversible step you recommend, then tell Kevin in one line with an Undo button (works for 24 hours). Step: hold a ticket (only while handling a message from Kevin, like hold_ticket). Refused for anything that stays with Kevin (security or decision labels, a ticket already on hold); then ask with ask_kevin. Never for anything irreversible, security-core, money or public.',
    ACT_AND_TELL_SHAPE,
    async (input) => {
      const done = await holdStep(deps, input);
      if (typeof done === 'string') return done;
      const eventId = appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'warn', payload: { stage: ACT_STAGE, action: input.action, target: done.target, holdId: done.holdId, reason: input.reason, line: done.line } });
      await deps.notify({ kind: 'command_reply', message: 'leon.act_done', text: done.line, buttons: [undoButton(eventId)] });
      return `done and Kevin told, with an Undo button for 24 hours: ${done.target}`;
    },
  );
  const recent = defineTool(
    deps,
    'recent_steps',
    { ownerWord: 'none' },
    'Send Kevin one message with every act_and_tell step of the last 24 hours, each with its Undo button. Use it when Kevin asks what Bullpen did.',
    {},
    async () => sendRecentSteps(deps),
  );
  return [act, recent];
}
