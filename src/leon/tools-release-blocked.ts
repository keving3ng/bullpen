import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { appendEvent } from '../store/events.js';
import { answerAllows, isReleaseYes } from './kevin-words.js';
import { releaseRefusal } from './ticket-decisions.js';
import { isTypedByKevin } from './turn-context.js';
import { defineTool, LEON_ACTOR } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

/**
 * BULLPEN-143: Kevin's typed plain-chat answer ("accept it as is") returns a blocked ticket to Ready. Only on Kevin's own
 * typed message (never voice, a button tap or a system turn), only with words quoted from that message, and only under
 * the same guards as an answer to a ticket question (releaseRefusal). BULLPEN-422: the quote must be a yes (isReleaseYes). The words go into a
 * comment, never into the spec. Dispatch rules are unchanged: a Bullpen self-ticket still needs Kevin's keg-stamper tap.
 */
export const RELEASE_BLOCKED_SHAPE = {
  id: z.string().min(1).describe('The blocked ticket in a managed project'),
  kevins_words: z.string().min(1).max(2000).describe("Kevin's exact words from his message that release it, quoted"),
};

const TURN_REFUSAL = "refused: only Kevin's own typed message can release a blocked ticket (not voice, a button or a system turn); ask him to type it";
const WORDS_REFUSAL = "refused: kevins_words must be quoted exactly from Kevin's message";
/** BULLPEN-422: the quote must itself say yes, in a message with no question, negation or deferral. */
const YES_REFUSAL = "refused: not a plain yes about this ticket: Kevin's whole message must say yes and name it, e.g. \"POUR-1: accept it as is\"";

function normalize(text: string): string {
  return text.toLowerCase().replace(/[\s"'“”‘’]+/g, ' ').trim();
}

export function buildReleaseBlockedTool(deps: LeonToolDeps): SdkMcpToolDefinition {
  const refuse = (ticket: string, reason: string, text: string): string => {
    appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', ticket, payload: { tool: 'release_blocked_ticket', reason } });
    return text;
  };
  return defineTool(
    deps,
    'release_blocked_ticket',
    "Move a blocked ticket back to Ready on Kevin's typed answer in plain chat (e.g. \"accept it as is\"), with his exact words recorded as a comment. Only while handling his own typed message; refused for voice, buttons and system turns, human-step/human-only tickets, tickets not blocked, and blockers not for the agent or Kevin.",
    RELEASE_BLOCKED_SHAPE,
    async (input) => {
      const origin = deps.turn.current();
      if (!isTypedByKevin(origin) || origin.kind !== 'kevin_telegram' || origin.tapped === true) return refuse(input.id, 'turn', TURN_REFUSAL);
      const words = input.kevins_words.trim();
      if (normalize(words) === '' || !normalize(origin.text).includes(normalize(words))) return refuse(input.id, 'words', WORDS_REFUSAL);
      // BULLPEN-456: a yes to a stored question releases only what the option it agrees with says.
      if (!isReleaseYes(words, origin.text, input.id) || !answerAllows(origin, 'release', input.id)) return refuse(input.id, 'not_yes', YES_REFUSAL);
      const state = await deps.workbench.getTicketState(input.id);
      const id = state.ticket.id;
      const refusal = releaseRefusal(state, deps.projects);
      if (refusal !== undefined) return refuse(id, refusal, `refused: ${id} stays as it is: ${refusal}`);
      await deps.workbench.updateTicket(id, state.ticket.version, { status: 'ready', blocker: null });
      const day = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
      let commented = true;
      // The ticket is Ready now: a failed comment must not report the release as unapplied.
      try {
        await deps.workbench.comment(id, `Kevin's words (Telegram, ${day}): "${words}". Bullpen cleared the blocker and moved the ticket to Ready on them.`);
      } catch (error) {
        commented = false;
        appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'error', ticket: id, payload: { stage: 'release_comment', message: error instanceof Error ? error.message : String(error) } });
      }
      appendEvent(deps.db, deps.redactor, { actor: 'kevin', kind: 'ticket_decision', ticket: id, payload: { ticket: id, source: 'release_blocked_ticket', answer: words, result: 'ready' } });
      return commented
        ? `Bullpen (code): ${id} moved to Ready with the blocker cleared; Kevin's words are recorded in a comment.`
        : `Bullpen (code): ${id} moved to Ready with the blocker cleared; recording Kevin's words as a comment failed.`;
    },
  );
}
