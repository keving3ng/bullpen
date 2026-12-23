/**
 * Leon's one bot tool. It only queues a spec: botkit validates it, shows Kevin what the bot could read and change,
 * and creates nothing until Kevin taps. Bullpen cannot approve, create or read a bot.
 */
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { listUnackedBotProposals, queueBotProposal } from '../store/bot-proposals.js';
import { defineTool } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';
import { isTypedByKevin } from './turn-context.js';
import type { TurnOrigin } from './turn-context.js';

const MAX_WAITING_PROPOSALS = 3;
/** Kevin reads these in the approval message: no control or direction-changing characters, no faked extra lines. */
const ONE_LINE = /^[^\p{C}\p{Zl}\p{Zp}]+$/u;
const PLAIN_LINES = /^(?:[^\p{C}\p{Zl}\p{Zp}]|\n)+$/u;
/** botkit keeps this id for its own manager bot. */
const RESERVED_ID = 'manager';

/** The permissions botkit knows (its src/botkit/spec.py). It refuses anything else. */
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

/** Only Kevin's own typed message asks for a bot: a button tap answers another question and a voice transcript may be misheard. */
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
    "Propose a new Telegram bot to botkit. Only while handling Kevin's own typed message. Give it only the permissions his request needs. Kevin sees them in the manager bot and taps Create, or not.",
    PROPOSE_BOT_SHAPE,
    async (input) => {
      if (!isKevinsTypedRequest(deps.turn.current())) return "refused: a bot is proposed only while handling Kevin's own typed message";
      if (listUnackedBotProposals(deps.db, MAX_WAITING_PROPOSALS).length >= MAX_WAITING_PROPOSALS) {
        return 'refused: botkit has not collected the earlier proposals yet; tell Kevin';
      }
      if (input.id === RESERVED_ID) return 'refused: that id is reserved; pick another';
      const { id, name, purpose, persona, read, confirm, confirm_twice } = input;
      // JSON is valid YAML, so botkit's YAML parser reads exactly these values.
      const spec = JSON.stringify({ id, name, purpose, tools: { read: unique(read), confirm: unique(confirm), confirm_twice: unique(confirm_twice) } });
      queueBotProposal(deps.db, spec, persona, deps.now?.() ?? new Date());
      return 'sent to botkit: tell Kevin the manager bot will show him a Create button. Nothing exists until he taps it.';
    },
  );
  return [propose];
}
