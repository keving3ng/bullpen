import { createHash } from 'node:crypto';
import type { CreateTicketInput } from '../clients/workbench.js';
import { UNREACHABLE_LABEL } from '../unreachable-label.js';
import { unreachableKey } from '../selfdeploy/unreachable.js';
import type { UnreachableItem } from '../selfdeploy/unreachable.js';

const TITLE_CHARS = 90;
const KEY_CHARS = 24;
const FOLLOW_UP_PRIORITY = 2;
const HUMAN_LABEL = 'human-step';
const FOREGROUND_LABEL = 'no-bullpen';

const NEEDS_TEXT: Record<UnreachableItem['needs'], string> = {
  kevin_data: "data only Kevin can read",
  kevin_device: "Kevin's own device or screen",
  keys: 'keys only Kevin holds',
  other_repo: 'work in another repository',
};

function shortened(text: string): string {
  return text.length <= TITLE_CHARS ? text : `${text.slice(0, TITLE_CHARS - 1)}…`;
}

export function unreachableTicket(item: UnreachableItem, cause: string, projectId: string): CreateTicketInput {
  const foreground = item.needs === 'other_repo';
  const digest = createHash('sha256').update(unreachableKey(item, cause)).digest('hex').slice(0, KEY_CHARS);
  return {
    projectId,
    title: `Left over from ${cause}: ${shortened(item.item)}`,
    description: [
      `Linked to ${cause}: its change passed review and ships without this one acceptance item, which needs ${NEEDS_TEXT[item.needs]}.`,
      `Why Bullpen's agents could not do it: ${item.why}`,
      foreground ? 'This is a hand-off to a foreground agent: Bullpen never starts it.' : 'This is a step for Kevin, whenever it suits: nothing waits on it and Bullpen never starts it.',
      '',
      `Item: ${item.item}`,
    ].join('\n'),
    acceptance: `- ${item.item}\n- Or this ticket is closed with the reason the item is not needed.\n- Related: ${cause}.`,
    labels: [UNREACHABLE_LABEL, foreground ? FOREGROUND_LABEL : HUMAN_LABEL],
    status: 'ready',
    priority: FOLLOW_UP_PRIORITY,
    idempotencyKey: `release-unreachable-${digest}`,
  };
}

export function unreachableNote(item: UnreachableItem, followUp: string): string {
  return `This change ships without one acceptance item, which needs ${NEEDS_TEXT[item.needs]}: "${item.item}". It is now ${followUp}; nothing here waits on it.`;
}
