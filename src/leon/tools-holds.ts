import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { HOLD_TICKET_PATTERN, holdUntilText, liftHold, placeHold, resolveHoldUntil } from '../holds.js';
import { appendEvent } from '../store/events.js';
import { activeHold, listActiveHolds } from '../store/holds.js';
import type { TicketHold } from '../store/holds.js';
import { fenceUntrusted } from '../untrusted.js';
import { defineTool, LEON_ACTOR, requireManagedTicket } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';
import { answerAllows, answerNames } from './kevin-words.js';

/**
 * Leon's hold tools (BULLPEN-37). hold_ticket and release_hold act only in a turn Kevin started
 * (the TurnContext origin, never tool input), like create_directive's direct rule; list_holds works in any turn.
 */

const MAX_HOLD_REASON_LENGTH = 300;
const HOLDS_NEED_KEVIN = 'holds can only be set or released while handling a message from Kevin; this turn was not started by him';

export const HOLD_TICKET_SHAPE = {
  ticket: z.string().regex(HOLD_TICKET_PATTERN).describe('Workbench ticket id, e.g. VIVI-73'),
  reason: z.string().min(1).max(MAX_HOLD_REASON_LENGTH).describe("Kevin's reason, in a few words (shown in every refusal as 'held by Leon: <reason>')"),
  until: z.string().optional().describe('Local time HH:MM (BULLPEN_TZ) when the hold ends, e.g. 23:00 for the overnight kickoff; omit to hold until released'),
};

export const RELEASE_HOLD_SHAPE = {
  ticket: z.string().regex(HOLD_TICKET_PATTERN).describe('Workbench ticket id, e.g. VIVI-73'),
};

export const LIST_HOLDS_SHAPE = {};

type HoldTool = 'hold_ticket' | 'release_hold';

const KEVIN_ONLY_CHANGE_REASON = 'only Kevin can change this hold: /hold or /release';

const OTHER_TICKET_TAP = 'the question Kevin tapped was not about this ticket';

function kevinOnlyReleaseReason(ticket: string): string {
  return `only Kevin can release this hold: reply /release ${ticket}`;
}

/**
 * A hold Kevin set with /hold is his: Leon may neither replace it (hold_ticket) nor lift it
 * (release_hold), even in Kevin's turn. Returns the refusal (logged), or undefined.
 */
function refuseKevinsHold(deps: LeonToolDeps, tool: HoldTool, ticket: string): string | undefined {
  if (activeHold(deps.db, ticket, new Date())?.setBy !== 'kevin') return undefined;
  const reason = tool === 'release_hold' ? kevinOnlyReleaseReason(ticket) : KEVIN_ONLY_CHANGE_REASON;
  appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', ticket, payload: { tool, reason } });
  return `refused: ${reason}`;
}

/** The refusal text when this turn was not started by Kevin, or undefined when it was. */
export function refuseOutsideKevinTurn(deps: LeonToolDeps, tool: HoldTool, ticket: string): string | undefined {
  const origin = deps.turn.current();
  // BULLPEN-456: a tap on another ticket's question neither holds nor releases this one.
  const reason = origin.kind !== 'kevin_telegram' ? HOLDS_NEED_KEVIN : answerNames(origin, ticket) ? undefined : OTHER_TICKET_TAP;
  if (reason === undefined) return undefined;
  appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', ticket, payload: { tool, reason } });
  return `refused: ${reason}`;
}

/** BULLPEN-456: an answer releases or replaces a hold only when the chosen option says to release it. */
function refuseUnsaidRelease(deps: LeonToolDeps, tool: HoldTool, ticket: string): string | undefined {
  if (answerAllows(deps.turn.current(), 'release', ticket)) return undefined;
  const reason = `Kevin's answer did not say to release it: ask him to type "release ${ticket}"`;
  appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', ticket, payload: { tool, reason } });
  return `refused: ${reason}`;
}

/** BULLPEN-88: releasing or changing a hold can let work start, so a transcript cannot do it. */
export function refuseVoice(deps: LeonToolDeps, tool: HoldTool, ticket: string): string | undefined {
  const origin = deps.turn.current();
  if (origin.kind !== 'kevin_telegram' || origin.voice !== true) return undefined;
  appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', ticket, payload: { tool, reason: 'voice' } });
  return 'refused: a voice message cannot release or change a hold; ask Kevin to type it';
}

function holdJson(hold: TicketHold, tz: string): Record<string, unknown> {
  return { ticket: hold.ticket, reason: hold.reason, setBy: hold.setBy, setAt: hold.setAt, until: holdUntilText(hold, tz) };
}

export function buildHoldTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const hold = defineTool(
    deps,
    'hold_ticket',
    'Hold a ticket so nothing dispatches it (your dispatch, the heartbeat, Tess). Only while handling a message from Kevin in which he asks to hold, pause or wait on it. until: HH:MM local when he names a time. A hold Kevin set with /hold cannot be changed here.',
    HOLD_TICKET_SHAPE,
    async (input) => {
      const refusal = refuseOutsideKevinTurn(deps, 'hold_ticket', input.ticket);
      if (refusal !== undefined) return refusal;
      const ticket = await requireManagedTicket(deps, input.ticket);
      const kevinsHold = refuseKevinsHold(deps, 'hold_ticket', ticket.id);
      if (kevinsHold !== undefined) return kevinsHold;
      // BULLPEN-88: replacing a hold with a short one would release it.
      const voicedChange = activeHold(deps.db, ticket.id, new Date()) === undefined ? undefined : refuseVoice(deps, 'hold_ticket', ticket.id) ?? refuseUnsaidRelease(deps, 'hold_ticket', ticket.id);
      if (voicedChange !== undefined) return voicedChange;
      const now = new Date();
      const until = input.until === undefined ? undefined : resolveHoldUntil(input.until, now, deps.tz);
      const placed = placeHold(deps.db, deps.redactor, { ticket: ticket.id, reason: input.reason, actor: LEON_ACTOR, until, now });
      return `held: ${ticket.id} ${holdUntilText(placed, deps.tz)}`;
    },
  );

  const release = defineTool(
    deps,
    'release_hold',
    "Release a hold you set with hold_ticket. Only while handling a message from Kevin in which he lifts it; a hold Kevin set with /hold only he can release (/release <ticket>).",
    RELEASE_HOLD_SHAPE,
    async (input) => {
      const voiced = refuseVoice(deps, 'release_hold', input.ticket);
      if (voiced !== undefined) return voiced;
      const refusal = refuseOutsideKevinTurn(deps, 'release_hold', input.ticket);
      if (refusal !== undefined) return refusal;
      const kevinsHold = refuseKevinsHold(deps, 'release_hold', input.ticket);
      if (kevinsHold !== undefined) return kevinsHold;
      const unsaid = refuseUnsaidRelease(deps, 'release_hold', input.ticket);
      if (unsaid !== undefined) return unsaid;
      const released = liftHold(deps.db, deps.redactor, input.ticket, LEON_ACTOR, new Date());
      return released === undefined ? `no active hold on ${input.ticket}` : `released: ${input.ticket}`;
    },
  );

  const list = defineTool(
    deps,
    'list_holds',
    'List tickets on hold now (ticket, reason, who set it, until). Expired holds are not listed.',
    LIST_HOLDS_SHAPE,
    // Reasons were written by Leon or by code: fenced like Leon's other stored text.
    async () => fenceUntrusted('leon', JSON.stringify(listActiveHolds(deps.db, new Date()).map((held) => holdJson(held, deps.tz)))),
  );

  return [hold, release, list];
}
