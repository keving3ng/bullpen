import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { askButtons } from '../messaging/ask-buttons.js';
import type { Notice } from '../messaging/notifier.js';
import { appendEvent } from '../store/events.js';
import { OVERRIDE_BUTTON_LABEL, OVERRIDE_DECLINE_LABEL } from '../usage/override-offers.js';
import { defineTool, LEON_ACTOR, requireManagedTicket } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

/**
 * offer_usage_override (BULLPEN-149, only with BULLPEN_USAGE_OVERRIDE=on): sends Kevin the list of tickets Leon wants to
 * start past the usage limit, with a "Start despite limit" button. Code writes the list into the question from the
 * tickets' Workbench titles and stores the ids with the ask, so the button and a later "start those" cover exactly
 * these ids. Sending the offer authorizes nothing: only Kevin's tap or his own typed words do (src/usage/override.ts).
 */

const MAX_OFFER_TICKETS = 20;
const MAX_TITLE_CHARS = 80;
const WHITESPACE = /\s+/g;

export const OFFER_USAGE_OVERRIDE_SHAPE = {
  tickets: z.array(z.string().min(1).max(64)).min(1).max(MAX_OFFER_TICKETS)
    .describe('The ticket ids the usage limit is holding back and that you propose to start now. Kevin sees them by title with one tap button.'),
};

function shortTitle(title: string): string {
  const flat = title.replace(WHITESPACE, ' ').trim();
  return flat.length <= MAX_TITLE_CHARS ? flat : `${flat.slice(0, MAX_TITLE_CHARS - 1)}…`;
}

export function buildUsageOverrideTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const offer = defineTool(
    deps,
    'offer_usage_override',
    'Offer Kevin one tap to start tickets despite the usage limit. Use it when dispatch was refused for usage and the tickets are worth starting anyway; never ask him to type ticket ids. Bullpen writes the list from the ticket titles and attaches the button. His tap, or his typed "start those despite the limit" afterwards, is what allows the override: then dispatch each ticket with override_usage. Sending the offer allows nothing by itself.',
    OFFER_USAGE_OVERRIDE_SHAPE,
    async (input) => {
      const ids = [...new Set(input.tickets.map((id) => id.trim().toUpperCase()))];
      const tickets = await Promise.all(ids.map((id) => requireManagedTicket(deps, id)));
      const lines = tickets.map((ticket) => `${ticket.id}: ${shortTitle(ticket.title)}`);
      const question = `The usage limit is holding back ${lines.length} ticket${lines.length === 1 ? '' : 's'}. Start ${lines.length === 1 ? 'it' : 'them'} anyway?\n${lines.join('\n')}`;
      const options = [OVERRIDE_BUTTON_LABEL, OVERRIDE_DECLINE_LABEL];
      const askId = appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'ask', payload: { question, options, overrideTickets: tickets.map((ticket) => ticket.id) } });
      const notice: Notice = { kind: 'question', text: question, buttons: askButtons(askId, options), decision: { tickets: tickets.map((ticket) => ticket.id), key: 'usage override' } };
      // BULLPEN-174: offered while Kevin talks to Leon, it goes now; otherwise it waits in his decision queue.
      if (deps.turn.current().kind === 'kevin_telegram') notice.bypassQueue = 'conversation';
      await deps.notify(notice);
      return `offered ${lines.length} ticket${lines.length === 1 ? '' : 's'}; wait for Kevin's tap or his own words before dispatching with override_usage`;
    },
  );
  return [offer];
}
