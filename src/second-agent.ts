import type { TicketBlocker, WorkbenchTicket } from './clients/workbench.js';

export const SECOND_AGENT_ACTION = 'A second agent on the Mac confirms it is live and reviewed, then closes it with agent_close';
const SECURITY_LABELS: readonly string[] = ['security', 'security-core'];
const INVISIBLE_CHARACTERS = /\p{Cf}/gu;
const WAITS_SECONDS = 365 * 24 * 60 * 60;
const MS_PER_SECOND = 1000;

export function isSecurityLabel(label: string): boolean {
  return SECURITY_LABELS.includes(label.normalize('NFKC').replace(INVISIBLE_CHARACTERS, '').trim().toLowerCase());
}

export function isSecurityTicket(ticket: Pick<WorkbenchTicket, 'labels' | 'labelsUnreadable'>): boolean {
  if (ticket.labelsUnreadable === true || ticket.labels === undefined) return true;
  return ticket.labels.some(isSecurityLabel);
}

export function secondAgentReason(commit: string | undefined): string {
  const named = commit === undefined ? '' : ` at commit ${commit}`;
  return `Finished${named}. It is a security ticket, or its labels could not be read, so it waits for a second agent on the Mac to confirm it and close it. Nothing is needed from Kevin.`;
}

export function secondAgentBlocker(reason: string, now: Date): Record<string, unknown> {
  const checkAfter = Math.floor(now.getTime() / MS_PER_SECOND) + WAITS_SECONDS;
  return { cause: 'verification', reason, check_after: checkAfter, resolution: { owner: 'agent', action: SECOND_AGENT_ACTION } };
}

export function waitsForSecondAgent(blocker: Pick<TicketBlocker, 'resolutionAction'> | undefined): boolean {
  return blocker?.resolutionAction === SECOND_AGENT_ACTION;
}
