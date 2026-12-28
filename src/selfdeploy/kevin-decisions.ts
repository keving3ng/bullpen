import type { WorkbenchTicket } from '../clients/workbench.js';
import { envSafe } from '../coordinator/env.js';

const MAX_DECISION_CHARS = 500;

export function kevinDecisionLines(ticketId: string, ticket: Pick<WorkbenchTicket, 'decisions'>, redact: (text: string) => string = (text) => text): string[] {
  const oneLine = (text: string): string => envSafe(redact(text), MAX_DECISION_CHARS).replace(/\n/g, ' ');
  return (ticket.decisions ?? []).map(({ what, outcome }) => `- ${ticketId}: Kevin was asked "${oneLine(what)}" and answered "${oneLine(outcome)}"`);
}
