import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { HOLD_TICKET_PATTERN, holdUntilText, liftHold, placeHold, resolveHoldUntil } from '../holds.js';
import { appendEvent } from '../store/events.js';
import { activeHold, listActiveHolds } from '../store/holds.js';
import type { TicketHold } from '../store/holds.js';
import { fenceUntrusted } from '../untrusted.js';
import { defineTool, LEON_ACTOR, requireManagedTicket } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';
import { answerAllows, answerNames, isClearHold } from './kevin-words.js';
import type { TurnOrigin } from './turn-context.js';
import { askForWord, confirmedByButton } from './word-ask.js';
import type { WordRequest } from './word-ask.js';
import { unaskedTurnSays } from './unasked-wording.js';
import { ticketPrefixOf } from '../config.js';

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

type HoldTool = 'hold_ticket' | 'release_hold' | 'hand_off_ticket';

const KEVIN_ONLY_CHANGE_REASON = 'only Kevin can change this hold: /hold or /release';

const HANDOFFS_NEED_KEVIN = 'a ticket is handed off only while handling a message from Kevin; this turn was not started by him';
const OTHER_TICKET_TAP = 'the question Kevin tapped was not about this ticket';

function kevinOnlyReleaseReason(ticket: string): string {
  return `only Kevin can release this hold: reply /release ${ticket}`;
}

function refuseKevinsHold(deps: LeonToolDeps, tool: HoldTool, ticket: string): string | undefined {
  if (activeHold(deps.db, ticket, new Date())?.setBy !== 'kevin') return undefined;
  const reason = tool === 'release_hold' ? kevinOnlyReleaseReason(ticket) : KEVIN_ONLY_CHANGE_REASON;
  appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', ticket, payload: { tool, reason } });
  return `refused: ${reason}`;
}

export function refuseOutsideKevinTurn(deps: LeonToolDeps, tool: HoldTool, ticket: string): string | undefined {
  const origin = deps.turn.current();
  const reason = origin.kind !== 'kevin_telegram' ? (tool === 'hand_off_ticket' ? HANDOFFS_NEED_KEVIN : HOLDS_NEED_KEVIN) : answerNames(origin, ticket) ? undefined : OTHER_TICKET_TAP;
  if (reason === undefined) return undefined;
  appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', ticket, payload: { tool, reason } });
  return `refused: ${reason}`;
}

async function refuseUnsaidRelease(deps: LeonToolDeps, tool: HoldTool, ticket: string, change?: { reason: string; until: string | undefined }): Promise<string | undefined> {
  const origin = deps.turn.current();
  const action = tool === 'hold_ticket' ? 'rehold' as const : 'release_hold' as const;
  const request = change === undefined ? releaseRequest(ticket) : holdRequest(ticket, change, 'rehold');
  if (confirmedByButton(origin, action, request.subject)) return undefined;
  if (answerAllows(origin, 'release', ticket) && unaskedTurnSays(origin, { action: tool === 'hold_ticket' ? 'rehold' : 'release', ticket, prefixes: deps.projects.map(ticketPrefixOf) })) return undefined;
  const wording = tool === 'hold_ticket' ? 'hold' : 'release';
  const reason = `Kevin's answer did not say to release it: ask him to type "${wording} ${ticket}"`;
  appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', ticket, payload: { tool, reason } });
  return askForWord(deps, request, reason);
}

function releaseRequest(ticket: string): WordRequest {
  const id = ticket.toUpperCase();
  return { action: 'release_hold', subject: id, label: `Release the hold on ${id}`, call: `release_hold ${JSON.stringify({ ticket: id })}`, ticket: id };
}

export async function refuseUnsaidWord(deps: LeonToolDeps, request: WordRequest & { ticket: string }, clear: (origin: TurnOrigin) => boolean): Promise<string | undefined> {
  const origin = deps.turn.current();
  if (clear(origin) || confirmedByButton(origin, request.action, request.subject)) return undefined;
  const reason = `Kevin has not clearly said to do this: ${request.label}`;
  appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', ticket: request.ticket, payload: { tool: request.action, reason } });
  return askForWord(deps, request, reason);
}

export function holdRequest(ticket: string, change: { reason: string; until: string | undefined }, action: 'hold' | 'rehold' = 'hold'): WordRequest & { ticket: string } {
  const id = ticket.toUpperCase();
  const args = JSON.stringify({ ticket: id, reason: change.reason, ...(change.until === undefined ? {} : { until: change.until }) });
  const label = action === 'hold' ? `Hold ${id}` : `Keep ${id} on hold`;
  const ends = change.until === undefined ? 'until released' : `until ${change.until}`;
  return { action, subject: args, label, call: `hold_ticket ${args}`, ticket: id, detail: `${change.reason} (${ends})` };
}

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
    { ownerWord: ['hold', 'rehold'] },
    'Hold a ticket so nothing dispatches it (your dispatch, the heartbeat, Tess). Only while handling a message from Kevin in which he asks to hold, pause or wait on it. until: HH:MM local when he names a time. A hold Kevin set with /hold cannot be changed here.',
    HOLD_TICKET_SHAPE,
    async (input) => {
      const refusal = refuseOutsideKevinTurn(deps, 'hold_ticket', input.ticket);
      if (refusal !== undefined) return refusal;
      const ticket = await requireManagedTicket(deps, input.ticket);
      const kevinsHold = refuseKevinsHold(deps, 'hold_ticket', ticket.id);
      if (kevinsHold !== undefined) return kevinsHold;
      const unsaidHold = activeHold(deps.db, ticket.id, new Date()) === undefined
        ? await refuseUnsaidWord(deps, holdRequest(ticket.id, { reason: input.reason, until: input.until }), isClearHold)
        : refuseVoice(deps, 'hold_ticket', ticket.id) ?? await refuseUnsaidRelease(deps, 'hold_ticket', ticket.id, { reason: input.reason, until: input.until });
      if (unsaidHold !== undefined) return unsaidHold;
      const now = new Date();
      const until = input.until === undefined ? undefined : resolveHoldUntil(input.until, now, deps.tz);
      const placed = placeHold(deps.db, deps.redactor, { ticket: ticket.id, reason: input.reason, actor: LEON_ACTOR, until, now });
      return `held: ${ticket.id} ${holdUntilText(placed, deps.tz)}`;
    },
  );

  const release = defineTool(
    deps,
    'release_hold',
    { ownerWord: 'release_hold' },
    "Release a hold you set with hold_ticket. Only while handling a message from Kevin in which he lifts it, naming the ticket id; a hold Kevin set with /hold only he can release (/release <ticket>).",
    RELEASE_HOLD_SHAPE,
    async (input) => {
      const voiced = refuseVoice(deps, 'release_hold', input.ticket);
      if (voiced !== undefined) return voiced;
      const refusal = refuseOutsideKevinTurn(deps, 'release_hold', input.ticket);
      if (refusal !== undefined) return refusal;
      const kevinsHold = refuseKevinsHold(deps, 'release_hold', input.ticket);
      if (kevinsHold !== undefined) return kevinsHold;
      const unsaid = await refuseUnsaidRelease(deps, 'release_hold', input.ticket);
      if (unsaid !== undefined) return unsaid;
      const released = liftHold(deps.db, deps.redactor, input.ticket, LEON_ACTOR, new Date());
      return released === undefined ? `no active hold on ${input.ticket}` : `released: ${input.ticket}`;
    },
  );

  const list = defineTool(
    deps,
    'list_holds',
    { ownerWord: 'none' },
    'List tickets on hold now (ticket, reason, who set it, until). Expired holds are not listed.',
    LIST_HOLDS_SHAPE,
    async () => fenceUntrusted('leon', JSON.stringify(listActiveHolds(deps.db, new Date()).map((held) => holdJson(held, deps.tz)))),
  );

  return [hold, release, list];
}
