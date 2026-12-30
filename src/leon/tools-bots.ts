import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { listUnackedBotProposals, queueBotProposal } from '../store/bot-proposals.js';
import { defineTool } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';
import { isTypedByKevin } from './turn-context.js';
import { isClearWord } from './kevin-words.js';
import { askForWord, confirmedByButton } from './word-ask.js';
import type { TurnOrigin } from './turn-context.js';

const MAX_WAITING_PROPOSALS = 3;
const ONE_LINE = /^[^\p{C}\p{Zl}\p{Zp}]+$/u;
const PLAIN_LINES = /^(?:[^\p{C}\p{Zl}\p{Zp}]|\n)+$/u;
const RESERVED_ID = 'manager';

const PROPOSE_BOT_SHAPE = {
  id: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/).describe('Short id, e.g. run-coach'),
  name: z.string().max(64).regex(ONE_LINE).describe('Display name'),
  purpose: z.string().max(300).regex(ONE_LINE).describe('What it is for, in one line'),
  persona: z.string().max(1500).regex(PLAIN_LINES).describe('How it talks'),
  read: z.array(z.enum(['intervals.calendar', 'intervals.activities', 'intervals.fitness'])).max(3).default([]),
  confirm: z.array(z.enum(['intervals.calendar.change', 'intervals.activity.edit'])).max(2).default([])
    .describe('Changes the bot may make after one tap from Kevin'),
  confirm_twice: z.array(z.enum(['intervals.activity.delete'])).max(1).default([]).describe('Changes after two taps'),
};

function isKevinsTypedRequest(origin: TurnOrigin): boolean {
  return isTypedByKevin(origin) && origin.kind === 'kevin_telegram' && origin.tapped !== true;
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

export function buildBotTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const propose = defineTool(
    deps,
    'propose_bot',
    { ownerWord: 'propose_bot' },
    "Propose a new Telegram bot to botkit. Only while handling Kevin's own typed message. Give it only the permissions his request needs. Kevin sees them in the manager bot and taps Create, or not.",
    PROPOSE_BOT_SHAPE,
    async (input) => {
      const origin = deps.turn.current();
      const typed = isKevinsTypedRequest(origin) && isClearWord(origin);
      const subject = JSON.stringify(input);
      if (!typed && !confirmedByButton(origin, 'propose_bot', subject)) {
        const may = [`Reads: ${input.read.join(', ') || 'nothing'}.`, `Changes after one tap: ${input.confirm.join(', ') || 'nothing'}.`, `Changes after two taps: ${input.confirm_twice.join(', ') || 'nothing'}.`].join(' ');
        return askForWord(deps, { action: 'propose_bot', subject, label: `Propose the bot ${input.id}`, call: `propose_bot ${subject}`, detail: `${input.name}: ${input.purpose}\n${may}\nPersona: ${input.persona}` }, "a bot is proposed only while handling Kevin's own typed message");
      }
      if (listUnackedBotProposals(deps.db, MAX_WAITING_PROPOSALS).length >= MAX_WAITING_PROPOSALS) {
        return 'refused: botkit has not collected the earlier proposals yet; tell Kevin';
      }
      if (input.id === RESERVED_ID) return 'refused: that id is reserved; pick another';
      const { id, name, purpose, persona, read, confirm, confirm_twice } = input;
      const spec = JSON.stringify({ id, name, purpose, tools: { read: unique(read), confirm: unique(confirm), confirm_twice: unique(confirm_twice) } });
      queueBotProposal(deps.db, spec, persona, deps.now?.() ?? new Date());
      return 'sent to botkit: tell Kevin the manager bot will show him a Create button. Nothing exists until he taps it.';
    },
  );
  return [propose];
}
