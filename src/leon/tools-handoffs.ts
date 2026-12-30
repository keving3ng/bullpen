import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { handoffBriefFor, handoffListText, markHandoff, refreshHandoffs } from '../handoffs.js';
import { fenceUntrusted } from '../untrusted.js';
import { defineTool, requireManagedTicket } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';
import { isClearWord } from './kevin-words.js';
import { refuseOutsideKevinTurn, refuseUnsaidWord } from './tools-holds.js';

const HandoffLine = z.string().min(1).max(500);

const HAND_OFF_TICKET_SHAPE = {
  ticket: z.string().min(1).describe('Workbench ticket id in a managed project, e.g. SITE-68'),
  why: HandoffLine.describe("Why it goes to Kevin's laptop agent, in a few of his words"),
  done: z.array(HandoffLine).max(8).optional().describe('What is already done that his agent can reach: commits, pushed branches, files, screenshots'),
  constraints: z.array(HandoffLine).max(8).optional().describe('What his agent must keep to'),
};

const LIST_HANDOFFS_SHAPE = {
  send_brief: z.string().min(1).optional().describe('A ticket on the list whose brief Kevin asked for: Bullpen sends it to him word for word as its own message'),
};

export function buildHandoffTools(deps: LeonToolDeps, isProtected: (ticket: WorkbenchTicket) => boolean): SdkMcpToolDefinition[] {
  const now = deps.now ?? ((): Date => new Date());

  const handOff = defineTool(
    deps,
    'hand_off_ticket',
    { ownerWord: 'hand_off' },
    "Hand a ticket to Kevin's own laptop agent: nothing in Bullpen starts it any more, and it gets a brief he can paste. Only while handling a message from Kevin in which he asks for it. Use it instead of a hold for work he drives himself. Lifts a hold you set.",
    HAND_OFF_TICKET_SHAPE,
    async (input) => {
      const refusal = refuseOutsideKevinTurn(deps, 'hand_off_ticket', input.ticket);
      if (refusal !== undefined) return refusal;
      const ticket = await requireManagedTicket(deps, input.ticket);
      const id = ticket.id.toUpperCase();
      const unsaid = await refuseUnsaidWord(deps, { action: 'hand_off', subject: JSON.stringify({ ...input, ticket: id }), label: `Hand off ${id}`, call: `hand_off_ticket ${JSON.stringify({ ...input, ticket: id })}`, ticket: id, detail: [input.why, ...(input.done ?? []), ...(input.constraints ?? [])].join('\n') }, isClearWord);
      if (unsaid !== undefined) return unsaid;
      const outcome = await markHandoff(
        { db: deps.db, redactor: deps.redactor, workbench: deps.workbench, now, isProtected },
        { ticket: ticket.id, setBy: 'leon', why: input.why, ...(input.done === undefined ? {} : { done: input.done }), ...(input.constraints === undefined ? {} : { constraints: input.constraints }) },
      );
      if (!outcome.ok) return `refused: ${outcome.reason}`;
      const lifted = outcome.liftedHold ? ' Your hold on it was lifted.' : '';
      const uncommented = outcome.commented ? '' : ' The brief could not be posted on the ticket.';
      return `handed off: ${outcome.ticket}.${lifted}${uncommented} Tell Kevin in one line to send /handoffs ${outcome.ticket} for the brief to paste.`;
    },
  );

  const list = defineTool(
    deps,
    'list_handoffs',
    { ownerWord: 'send_brief' },
    "Kevin's hand-off list: the tickets waiting for his laptop agent. Checks Workbench first, so finished ones are off it. Never retype a brief: pass send_brief when he asks for one.",
    LIST_HANDOFFS_SHAPE,
    async (input) => {
      await refreshHandoffs({ db: deps.db, redactor: deps.redactor, workbench: deps.workbench, now });
      if (input.send_brief === undefined) return fenceUntrusted('workbench', handoffListText(deps.db, now()));
      if (deps.turn.current().kind !== 'kevin_telegram') return 'refused: a brief is sent only while handling a message from Kevin';
      const brief = handoffBriefFor(deps.db, input.send_brief);
      if (brief === undefined) return `not sent: ${input.send_brief} is not on his hand-off list`;
      const id = input.send_brief.toUpperCase();
      const unsaid = await refuseUnsaidWord(deps, { action: 'send_brief', subject: id, label: `Send the brief for ${id}`, call: `list_handoffs ${JSON.stringify({ send_brief: id })}`, ticket: id }, isClearWord);
      if (unsaid !== undefined) return unsaid;
      return `brief ${await deps.notify({ kind: 'command_reply', text: brief, verbatim: true })}`;
    },
  );

  return [handOff, list];
}
