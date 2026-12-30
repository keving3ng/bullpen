import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { NEXT_AGENT_NOTE } from '../clients/comment-parts.js';
import { appendEvent } from '../store/events.js';
import { kevinAnswerOf, whenOnKevinsList } from '../off-kevin-list.js';
import { answerAllows, asksOrQuotes, isReleaseOrder, isReleaseYes } from './kevin-words.js';
import { askForWord, confirmedByButton } from './word-ask.js';
import { changedSinceAsked, liftElsewhereHold, releaseRefusal } from './ticket-decisions.js';
import { writeLifted } from '../kevin-hold.js';
import { isTypedByKevin } from './turn-context.js';
import { defineTool, LEON_ACTOR } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

export const RELEASE_BLOCKED_SHAPE = {
  id: z.string().min(1).describe('The blocked ticket in a managed project'),
  kevins_words: z.string().min(1).max(2000).describe("Kevin's exact words from his message that release it, quoted"),
};

const TURN_REFUSAL = "refused: only Kevin's own typed message can release a blocked ticket (not voice, a button or a system turn); ask him to type it";
const WORDS_REFUSAL = "refused: kevins_words must be quoted exactly from Kevin's message";
const yesRefusal = (ticket: string): string => `refused: not a plain yes or release order about this ticket: Kevin's whole message must be one naming it, e.g. "release ${ticket.toUpperCase()}"`;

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
    { ownerWord: 'release_blocked' },
    "Move a blocked ticket back to Ready on Kevin's typed answer in plain chat (e.g. \"accept it as is\"), with his exact words recorded as a comment. Only while handling his own typed message; refused for voice, buttons and system turns, human-step/human-only tickets, tickets not blocked, and blockers not for the agent or Kevin.",
    RELEASE_BLOCKED_SHAPE,
    async (input) => {
      const origin = deps.turn.current();
      const ticketId = input.id.toUpperCase();
      const blockedBy = (await deps.workbench.getTicketState(input.id)).blocker?.reason ?? '';
      const subject = JSON.stringify([ticketId, blockedBy]);
      const confirmed = confirmedByButton(origin, 'release_blocked', subject);
      const askToRelease = async (cause: string, text: string): Promise<string> => {
        refuse(input.id, cause, text);
        return askForWord(deps, { action: 'release_blocked', subject, label: `Release ${ticketId}`, detail: `Blocked on: ${blockedBy}`, call: `release_blocked_ticket ${JSON.stringify({ id: ticketId, kevins_words: `Release ${ticketId}` })}`, ticket: ticketId }, text.replace('refused: ', ''));
      };
      if (origin.kind !== 'kevin_telegram' || (!confirmed && !isTypedByKevin(origin))) return refuse(input.id, 'turn', TURN_REFUSAL);
      if (!confirmed && origin.tapped === true) return askToRelease('turn', TURN_REFUSAL);
      const words = confirmed ? `Release ${ticketId}` : input.kevins_words.trim();
      if (!confirmed) {
        if (normalize(words) === '' || !normalize(origin.text).includes(normalize(words))) return refuse(input.id, 'words', WORDS_REFUSAL);
        const releases = isReleaseYes(words, origin.text, input.id) || isReleaseOrder(words, origin.text, input.id);
        if (asksOrQuotes(origin.text) || !releases || !answerAllows(origin, 'release', input.id)) return askToRelease('not_yes', yesRefusal(input.id));
      }
      const state = await deps.workbench.getTicketState(input.id);
      const id = state.ticket.id;
      if (confirmed && (state.blocker?.reason ?? '') !== blockedBy) return refuse(id, 'blocker_changed', `refused: what blocks ${id} changed while releasing it; call again`);
      if (!confirmed && !isReleaseOrder(words, origin.text, id) && changedSinceAsked(deps.db, state, deps.redactor)) {
        return askToRelease('blocker_changed', `refused: what blocks ${id} changed since Kevin was asked, so his yes does not cover it`);
      }
      const refusal = releaseRefusal(state, deps.projects);
      if (refusal !== undefined) return refuse(id, refusal, `refused: ${id} stays as it is: ${refusal}`);
      const said = kevinAnswerOf(deps.redactor, origin, words);
      await writeLifted(deps.workbench, state, (version) => deps.workbench.updateTicket(id, version, { status: 'ready', blocker: null, ...whenOnKevinsList(state, said) }));
      const unrecorded = await deps.recordKevinDecision?.(id, confirmed ? `${id}: Kevin confirmed this release on a button Bullpen sent him.` : `${id}: no question was shown; Kevin typed this himself to release the ticket from its blocker.`, words, false);
      const warning = unrecorded === undefined ? '' : ` ${unrecorded}`;
      liftElsewhereHold(deps.db, deps.redactor, id, deps.now?.() ?? new Date());
      const day = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
      let commented = true;
      try {
        await deps.workbench.comment(id, `Kevin's words (Telegram, ${day}): "${words}". Bullpen cleared the blocker and moved the ticket to Ready on them.`, NEXT_AGENT_NOTE);
      } catch (error) {
        commented = false;
        appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'error', ticket: id, payload: { stage: 'release_comment', message: error instanceof Error ? error.message : String(error) } });
      }
      appendEvent(deps.db, deps.redactor, { actor: 'kevin', kind: 'ticket_decision', ticket: id, payload: { ticket: id, source: 'release_blocked_ticket', answer: words, result: 'ready' } });
      return commented
        ? `Bullpen (code): ${id} moved to Ready with the blocker cleared; Kevin's words are recorded in a comment.${warning}`
        : `Bullpen (code): ${id} moved to Ready with the blocker cleared; recording Kevin's words as a comment failed.${warning}`;
    },
  );
}
