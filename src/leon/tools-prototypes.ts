import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { KegError } from '../clients/keg.js';
import type { KegPrototypesClient } from '../clients/keg-prototypes.js';
import { BRIEF_SHAPE, briefSchema, PROTOTYPE_STACK, prototypeNameSchema } from '../prototypes/brief.js';
import { listPrototypes } from '../store/prototypes.js';
import { defineTool } from './tool-kit.js';
import { isClearWord } from './kevin-words.js';
import { askForWord, confirmedByButton } from './word-ask.js';
import type { LeonToolDeps } from './tool-kit.js';

const PROPOSE_SHAPE = {
  name: prototypeNameSchema.describe('Short name, e.g. gut-check'),
  does: BRIEF_SHAPE.does.describe('What it does, one line, plain words'),
  leaves_out: BRIEF_SHAPE.leaves_out.describe('What it leaves out, one line'),
  effort: BRIEF_SHAPE.effort.describe('Rough effort in plain words, e.g. "3 tickets, done tonight if usage allows"'),
};
const NAME_SHAPE = { name: prototypeNameSchema };

const REFUSALS: Readonly<Record<string, string>> = {
  name_taken: 'that name is taken; pick another',
  too_many_pending: 'three prototypes already wait for his approval; he has to answer one first',
  short_of_resources: 'Jonas is short of memory or disk, so Keg will not start another one',
  prototypes_not_configured: 'prototypes are not set up yet: Kevin still has to run the one-time setup',
};

function isTypedDrop(deps: LeonToolDeps, name: string): boolean {
  const origin = deps.turn.current();
  if (origin.kind !== 'kevin_telegram' || origin.tapped === true || origin.voice === true) return false;
  return origin.text.trim().toLowerCase().replace(/[.!]+$/, '').replace(/\s+/g, ' ') === `drop ${name}`;
}

export function buildPrototypeTools(deps: LeonToolDeps, keg: Pick<KegPrototypesClient, 'request' | 'drop'>): SdkMcpToolDefinition[] {
  const propose = defineTool(
    deps,
    'propose_prototype',
    { ownerWord: 'propose_prototype' },
    `Ask Keg to build a new prototype from a four-field brief (stack is always ${PROTOTYPE_STACK}). Only while handling Kevin's own message. Kevin approves Keg's copy in keg-stamper; nothing is built before that.`,
    PROPOSE_SHAPE,
    async (input) => {
      const origin = deps.turn.current();
      const subject = JSON.stringify(input);
      if (!isClearWord(origin) && !confirmedByButton(origin, 'propose_prototype', subject)) {
        return askForWord(deps, { action: 'propose_prototype', subject, label: `Build the prototype ${input.name}`, call: `propose_prototype ${subject}`, detail: `Does: ${input.does}\nLeaves out: ${input.leaves_out}\nEffort: ${input.effort}` }, "a prototype is proposed only while handling Kevin's own message");
      }
      const brief = briefSchema.parse({ does: input.does, leaves_out: input.leaves_out, stack: PROTOTYPE_STACK, effort: input.effort });
      try {
        const record = await keg.request(input.name, brief);
        if (record.state === 'active') return 'that prototype already exists';
        return 'asked: tell Kevin to approve it in keg-stamper. Send him the brief in a few plain lines too.';
      } catch (error) {
        const known = error instanceof KegError && error.code !== undefined ? REFUSALS[error.code] : undefined;
        if (known !== undefined) return `refused: ${known}`;
        throw error;
      }
    },
  );
  const drop = defineTool(
    deps,
    'drop_prototype',
    { ownerWord: 'drop_prototype' },
    'Retire a prototype. Works only when Kevin\'s message right now is exactly "drop <name>"; otherwise ask him to send that. Its data is kept and keg-stamper offers a restore.',
    NAME_SHAPE,
    async (input) => {
      if (!isTypedDrop(deps, input.name) && !confirmedByButton(deps.turn.current(), 'drop_prototype', input.name)) {
        return askForWord(deps, { action: 'drop_prototype', subject: input.name, label: `Drop the prototype ${input.name}`, call: `drop_prototype ${JSON.stringify({ name: input.name })}` }, `ask Kevin to send exactly "drop ${input.name}"`);
      }
      await keg.drop(input.name);
      return 'dropped: its data is kept, and keg-stamper offers a restore';
    },
  );
  const list = defineTool(
    deps,
    'list_prototypes',
    { ownerWord: 'none' },
    'List the prototypes Bullpen knows about. Each active one is the project proto-<name>: file changes Kevin asks for as tickets there.',
    {},
    async () => JSON.stringify(listPrototypes(deps.db).map(({ name, state }) => ({ name, state, project: `proto-${name}` }))),
  );
  return [propose, drop, list];
}
